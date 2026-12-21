/**
 * Liquidator bot core. One `tick` looks at chain state and moves every auction one step forward:
 *
 *   flagged position, no auction -> open
 *   Bidding, open, not bid yet   -> bid (discount from the strategy, encrypted)
 *   Bidding, time over           -> close
 *   Revealing                    -> public decryption of (minBid, winner) -> finalizeClose
 *   Won, we won, in window       -> settle
 *   Won, window over             -> settleFallback (winner forfeited)
 *   Fallback                     -> settleFallback
 *   Won/Settled, bond left       -> withdrawBond
 *
 * Every step is permissionless or ours, and idempotent: several bots can tick concurrently; losing a race just
 * reverts that one step, which the bot logs and skips.
 *
 * Decryption rule: the bot decrypts only the auction's minBid and winner (public decryption).
 */
import type { Abi, Address, Hex, PublicClient, WalletClient } from 'viem';

/** Discount in bps for an auction, or null to stay out of it. */
export type Strategy = (ctx: { auctionId: bigint; positionId: bigint }) => number | null;

export const fixedStrategy =
  (bps: number): Strategy =>
  () =>
    bps;

export const randomStrategy =
  (minBps: number, maxBps: number, rng: () => number = Math.random): Strategy =>
  () =>
    Math.floor(minBps + rng() * (maxBps - minBps + 1));

export const neverBid: Strategy = () => null;

/** Parses "fixed:300", "random:200-900" or "never". */
export function parseStrategy(spec: string): Strategy {
  const [kind, arg = ''] = spec.split(':');
  if (kind === 'fixed') return fixedStrategy(Number(arg));
  if (kind === 'random') {
    const [lo, hi] = arg.split('-').map(Number);
    return randomStrategy(lo, hi);
  }
  if (kind === 'never') return neverBid;
  throw new Error(`Unknown strategy '${spec}' (use fixed:<bps>, random:<lo>-<hi> or never)`);
}

export interface LiquidatorDeps {
  publicClient: PublicClient;
  walletClient: WalletClient;
  market: Address;
  marketAbi: Abi;
  auction: Address;
  auctionAbi: Abi;
  strategy: Strategy;
  /** Encrypts a discount (euint16) for the auction contract, as this bot. */
  encryptDiscount(bps: number): Promise<{ handle: Hex; inputProof: Hex }>;
  /** Public decryption of [minBid, winner] with the KMS proof. */
  decryptReveal(minBidHandle: Hex, winnerHandle: Hex): Promise<{ abiEncodedCleartexts: Hex; decryptionProof: Hex }>;
  log?: (message: string) => void;
}

export type Action =
  'open' | 'bid' | 'close' | 'finalizeClose' | 'settle' | 'settleFallback' | 'withdrawBond' | 'failed';

export interface TickAction {
  action: Action;
  auctionId?: bigint;
  positionId?: bigint;
  detail?: string;
}

const State = { None: 0, Bidding: 1, Revealing: 2, Won: 3, Fallback: 4, Settled: 5 } as const;

type AuctionView = readonly [bigint, number, bigint, bigint, number, Address, number, Hex, Hex];

export async function tick(deps: LiquidatorDeps): Promise<TickAction[]> {
  const { publicClient, walletClient } = deps;
  const account = walletClient.account;
  if (account === undefined) throw new Error('walletClient has no account');
  const me = account.address.toLowerCase();
  const done: TickAction[] = [];

  const read = (address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    publicClient.readContract({ address, abi, functionName, args });

  async function send(
    action: Action,
    functionName: string,
    args: readonly unknown[],
    ids: { auctionId?: bigint; positionId?: bigint },
    value?: bigint,
  ): Promise<boolean> {
    try {
      const { request } = await publicClient.simulateContract({
        address: deps.auction,
        abi: deps.auctionAbi,
        functionName,
        args,
        account,
        value,
      });
      const hash = await walletClient.writeContract(request);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`reverted: ${hash}`);
      done.push({ action, ...ids });
      deps.log?.(`${action} ${JSON.stringify(ids, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
      return true;
    } catch (e) {
      const detail = String(e).split('\n')[0].slice(0, 160);
      done.push({ action: 'failed', detail: `${functionName}: ${detail}`, ...ids });
      deps.log?.(`skip ${functionName}: ${detail}`);
      return false;
    }
  }

  const now = (await publicClient.getBlock()).timestamp;

  // 1. Open auctions for flagged positions.
  const positions = (await read(deps.market, deps.marketAbi, 'positionCount')) as bigint;
  for (let id = 0n; id < positions; id++) {
    const info = (await read(deps.market, deps.marketAbi, 'positionInfo', [id])) as readonly unknown[];
    const flagged = info[4] as boolean;
    if (!flagged) continue;
    const active = (await read(deps.auction, deps.auctionAbi, 'activeAuctionOf', [id])) as bigint;
    if (active === 0n) await send('open', 'open', [id], { positionId: id });
  }

  // 2. Move every auction forward.
  const bond = (await read(deps.auction, deps.auctionAbi, 'bond')) as bigint;
  const count = (await read(deps.auction, deps.auctionAbi, 'auctionCount')) as bigint;
  for (let auctionId = 0n; auctionId < count; auctionId++) {
    const a = (await read(deps.auction, deps.auctionAbi, 'auction', [auctionId])) as AuctionView;
    const [positionId, state, biddingEndsAt, settleBy, , winner, , minBidHandle, winnerHandle] = a;
    const ids = { auctionId, positionId };
    const myBond = (await read(deps.auction, deps.auctionAbi, 'bondOf', [auctionId, account.address])) as bigint;
    const iWon = winner.toLowerCase() === me;

    if (state === State.Bidding) {
      if (now < biddingEndsAt) {
        if (myBond !== 0n) continue;
        const bps = deps.strategy({ auctionId, positionId });
        if (bps === null) continue;
        const { handle, inputProof } = await deps.encryptDiscount(bps);
        await send('bid', 'bid', [auctionId, handle, inputProof], ids, bond);
      } else {
        await send('close', 'close', [auctionId], ids);
      }
    } else if (state === State.Revealing) {
      const r = await deps.decryptReveal(minBidHandle, winnerHandle);
      await send('finalizeClose', 'finalizeClose', [auctionId, r.abiEncodedCleartexts, r.decryptionProof], ids);
    } else if (state === State.Won) {
      if (iWon && now <= settleBy) {
        if (await send('settle', 'settle', [auctionId], ids)) {
          await send('withdrawBond', 'withdrawBond', [auctionId], ids);
        }
      } else if (now > settleBy) {
        await send('settleFallback', 'settleFallback', [auctionId], ids);
      } else if (myBond !== 0n) {
        await send('withdrawBond', 'withdrawBond', [auctionId], ids);
      }
    } else if (state === State.Fallback) {
      await send('settleFallback', 'settleFallback', [auctionId], ids);
    } else if (state === State.Settled && myBond !== 0n) {
      await send('withdrawBond', 'withdrawBond', [auctionId], ids);
    }
  }
  return done;
}
