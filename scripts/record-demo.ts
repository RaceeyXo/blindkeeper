/**
 * Records the demo scenario for the split-screen page (web/).
 *
 * Runs one price crash against both markets on the in-process mock chain, with the real keeper and liquidator bots,
 * and writes what an outside observer can read at each step to web/public/scenario.json.
 *
 *   npm run record:demo
 *
 * Decryption rule: this script decrypts only BlindSweep's pick and the auction's minBid and winner (public
 * decryption, inside the bots) and the liquidators' own cBNB balances (user decryption). Position collateral and
 * debt in LendingMarket are never decrypted; the page shows their ciphertext handles.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { network } from 'hardhat';
import { type PublicClient, parseEther } from 'viem';

import { bigintReplacer, bucketize, scanBlindMarket, scanPublicLend } from '../bots/hunter/heatmap.ts';
import { runRound } from '../bots/keeper/core.ts';
import { type LiquidatorDeps, type Strategy, fixedStrategy, tick } from '../bots/liquidator/core.ts';
import { viemKeeperDeps } from '../bots/lib/viem-keeper-deps.ts';

const UNIT = 10n ** 6n;
const USD = 10n ** 8n;
const LT_BPS = 8000;
const BIDDING = 120;
const SETTLE = 300;
const FOREVER = 2 ** 47;

/** Six borrowers, identical in both markets: 10 BNB each, different debts. */
const BORROWERS = [
  { name: 'Ada', debt: 2_000n },
  { name: 'Ben', debt: 3_200n },
  { name: 'Chioma', debt: 3_800n },
  { name: 'Dayo', debt: 4_100n },
  { name: 'Emeka', debt: 4_500n },
  { name: 'Funmi', debt: 4_700n },
] as const;
const COLLATERAL = 10n;

/** The crash, in dollars per BNB. */
const PRICES = [600n, 580n, 540n, 500n, 460n];

const BOTS = [
  { name: 'Liquidator A', strategy: fixedStrategy(300), label: 'bids 3.00%' },
  { name: 'Liquidator B', strategy: fixedStrategy(650), label: 'bids 6.50%' },
] as const;

interface DemoEvent {
  side: 'public' | 'blind';
  kind: string;
  text: string;
}

async function main(): Promise<void> {
  // network.create() honours --network: in-process by default, or a running `hardhat node` (see web/README).
  const { fhevm, viem, networkHelpers } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner, keeper, hunter, botA, botB, ...rest] = wallets;
  const borrowers = BORROWERS.map((b, i) => ({ ...b, wallet: rest[i] }));
  const client = (await viem.getPublicClient()) as unknown as PublicClient;

  const names = new Map<string, string>();
  const nameOf = (a: string) => names.get(a.toLowerCase()) ?? `${a.slice(0, 6)}…${a.slice(-4)}`;
  for (const b of borrowers) names.set(b.wallet.account.address.toLowerCase(), b.name);
  names.set(hunter.account.address.toLowerCase(), 'Hunter');
  names.set(botA.account.address.toLowerCase(), BOTS[0].name);
  names.set(botB.account.address.toLowerCase(), BOTS[1].name);

  // --- Deploy both markets on one oracle ---------------------------------------------------------------------
  const oracle = await viem.deployContract('MockOracle', [owner.account.address, PRICES[0] * USD]);
  const cBNB = await viem.deployContract('ConfidentialBNB');
  const cUSD = await viem.deployContract('ConfidentialUSD');
  const market = await viem.deployContract('LendingMarket', [
    owner.account.address,
    cBNB.address,
    cUSD.address,
    oracle.address,
    LT_BPS,
  ]);
  const sweep = await viem.deployContract('BlindSweep', [market.address]);
  const auction = await viem.deployContract('SealedAuction', [
    owner.account.address,
    market.address,
    BigInt(BIDDING),
    BigInt(SETTLE),
    parseEther('0.001'),
  ]);
  await market.write.setBlindSweep([sweep.address]);
  await market.write.setAuction([auction.address]);
  await cUSD.write.mint([market.address, 1_000_000n * UNIT]);

  const bnb = await viem.deployContract('DemoERC20', ['Demo BNB', 'BNB']);
  const usd = await viem.deployContract('DemoERC20', ['Demo USD', 'USD']);
  const lend = await viem.deployContract('PublicLend', [bnb.address, usd.address, oracle.address, LT_BPS]);
  await usd.write.mint([lend.address, 1_000_000n * UNIT]);

  // --- Open the same positions in both ------------------------------------------------------------------------
  for (const b of borrowers) {
    const account = b.wallet.account;
    await bnb.write.mint([account.address, COLLATERAL * UNIT]);
    await bnb.write.approve([lend.address, 2n ** 255n], { account });
    await lend.write.deposit([COLLATERAL * UNIT], { account });
    await lend.write.borrow([b.debt * UNIT], { account });

    await cBNB.write.mint([account.address, COLLATERAL * UNIT]);
    await cBNB.write.setOperator([market.address, FOREVER], { account });
    for (const [fn, v] of [
      ['deposit', COLLATERAL * UNIT],
      ['borrow', b.debt * UNIT],
    ] as const) {
      const e = await fhevm.helpers.encryptUint64({
        value: v,
        contractAddress: market.address,
        userAddress: account.address,
      });
      await market.write[fn]([e.externalEuint64, e.inputProof], { account });
    }
  }

  // --- Actors -------------------------------------------------------------------------------------------------
  await usd.write.mint([hunter.account.address, 100_000n * UNIT]);
  await usd.write.approve([lend.address, 2n ** 255n], { account: hunter.account });

  const keeperDeps = viemKeeperDeps({
    blindSweep: sweep.address,
    blindSweepAbi: sweep.abi,
    publicClient: client,
    walletClient: keeper,
    decryptPick: async (pickHandle) => {
      const d = await fhevm.helpers.decryptPublicUint8WithSignatures({ euint8: pickHandle });
      return {
        pick: d.clearValue,
        abiEncodedCleartexts: d.checkSignaturesArgs.abiEncodedCleartexts,
        decryptionProof: d.checkSignaturesArgs.decryptionProof,
      };
    },
  });

  function bot(wallet: (typeof wallets)[number], strategy: Strategy): LiquidatorDeps {
    return {
      publicClient: client,
      walletClient: wallet,
      market: market.address,
      marketAbi: market.abi,
      auction: auction.address,
      auctionAbi: auction.abi,
      strategy,
      encryptDiscount: async (bps) => {
        const e = await fhevm.helpers.encryptUint16({
          value: bps,
          contractAddress: auction.address,
          userAddress: wallet.account.address,
        });
        return { handle: e.externalEuint16, inputProof: e.inputProof };
      },
      decryptReveal: async (minBid, winner) => {
        const r = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [minBid, winner] });
        return r.checkSignaturesArgs;
      },
    };
  }
  const bots = [
    { ...BOTS[0], wallet: botA, deps: bot(botA, BOTS[0].strategy) },
    { ...BOTS[1], wallet: botB, deps: bot(botB, BOTS[1].strategy) },
  ];
  for (const b of bots) {
    await cUSD.write.mint([b.wallet.account.address, 100_000n * UNIT]);
    await cUSD.write.setOperator([market.address, FOREVER], { account: b.wallet.account });
  }

  /** User decryption of a bot's own cBNB balance. */
  async function ownCbnb(wallet: (typeof wallets)[number]): Promise<bigint> {
    const handle = await cBNB.read.confidentialBalanceOf([wallet.account.address]);
    if (BigInt(handle) === 0n) return 0n;
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress: cBNB.address,
      userAddress: wallet.account.address,
    });
  }

  // --- Snapshots ----------------------------------------------------------------------------------------------
  const blindLiquidations = new Map<bigint, string>();
  const publicLiquidations = new Map<string, string>();

  async function snapshot() {
    const pub = await scanPublicLend(client, lend.address, lend.abi);
    const blind = await scanBlindMarket(client, market.address, market.abi);
    const heatmap = bucketize(pub.positions, pub.price, 20n * USD, 12);
    const blindRows = await Promise.all(
      blind.positions.map(async (p) => {
        const [, collateral, debt] = await market.read.positionInfo([p.id]);
        return {
          id: p.id,
          name: nameOf(p.owner),
          owner: p.owner,
          collateralHandle: collateral,
          debtHandle: debt,
          flagged: p.flagged,
          lastUpdateBlock: p.lastUpdateBlock,
          liquidatedBy: blindLiquidations.get(p.id) ?? null,
        };
      }),
    );
    return {
      price: pub.price,
      public: {
        positions: pub.positions.map((p) => ({
          name: nameOf(p.owner),
          owner: p.owner,
          collateral: p.collateral,
          debt: p.debt,
          liquidationPrice: p.liquidationPrice,
          healthy: p.debt === 0n || p.liquidationPrice <= pub.price,
          liquidatedBy: publicLiquidations.get(p.owner.toLowerCase()) ?? null,
        })),
        heatmap: { liquidatableNow: heatmap.liquidatableNow, buckets: heatmap.buckets },
      },
      blind: { positions: blindRows, flagged: blind.flagged },
    };
  }

  // --- Run the crash ------------------------------------------------------------------------------------------
  const frames: unknown[] = [];
  frames.push({ title: `Opening book at $${String(PRICES[0])}`, events: [], ...(await snapshot()) });

  for (const price of PRICES.slice(1)) {
    await oracle.write.setPrice([price * USD]);
    const events: DemoEvent[] = [];

    // Public: the hunter already knows every trigger price and liquidates the moment it is crossed.
    const pub = await scanPublicLend(client, lend.address, lend.abi);
    for (const p of pub.positions) {
      if (p.debt === 0n || p.liquidationPrice <= pub.price) continue;
      const before = await bnb.read.balanceOf([hunter.account.address]);
      await lend.write.liquidate([p.owner], { account: hunter.account });
      const seized = (await bnb.read.balanceOf([hunter.account.address])) - before;
      const profit = seized * price - p.debt; // 6-decimal BNB * $ = 6-decimal USD
      publicLiquidations.set(p.owner.toLowerCase(), 'Hunter');
      events.push({
        side: 'public',
        kind: 'liquidated',
        text:
          `Hunter liquidated ${nameOf(p.owner)} the moment $${String(price)} crossed their public trigger ` +
          `($${fmt(p.liquidationPrice, 8)}): repaid $${fmt(p.debt, 6)}, took ${fmt(seized, 6)} BNB ` +
          `(+$${fmt(profit, 6)}).`,
      });
    }

    // BlindKeeper: the keeper sweeps; only pick is revealed.
    const rounds = await runRound(keeperDeps);
    const flaggedNow = rounds.flatMap((r) => r.flagged);
    const sweeps = rounds.reduce((n, r) => n + r.sweeps, 0);
    events.push({
      side: 'blind',
      kind: 'sweep',
      text:
        `Keeper ran ${String(sweeps)} encrypted sweep${sweeps === 1 ? '' : 's'} over ${String(borrowers.length)} ` +
        `positions. Revealed: ` +
        (flaggedNow.length === 0
          ? 'NONE (no unhealthy position). Nothing else.'
          : `position${flaggedNow.length === 1 ? '' : 's'} ${flaggedNow.map((id) => `#${String(id)}`).join(', ')} ` +
            'unhealthy. Not by how much.'),
    });

    // Liquidators run their auctions to completion.
    for (let i = 0; i < 20; i++) {
      let acted = false;
      for (const b of bots) {
        for (const a of await tick(b.deps)) {
          if (a.action === 'failed') continue;
          acted = true;
          const auctionId = a.auctionId ?? (await auction.read.activeAuctionOf([a.positionId ?? 0n])) - 1n; // open reports only the position
          events.push(await describe(a.action, auctionId, b.name));
        }
      }
      if (acted) continue;
      const open = await anyBidding();
      if (!open) break;
      await networkHelpers.time.increase(BIDDING + 1);
    }

    frames.push({
      title: `BNB falls to $${String(price)}`,
      events,
      ...(await snapshot()),
    });
  }

  // Liquidators' own winnings, by user decryption.
  const winnings = [];
  for (const b of bots) winnings.push({ name: b.name, strategy: b.label, cbnb: await ownCbnb(b.wallet) });
  const hunterBnb = await bnb.read.balanceOf([hunter.account.address]);

  async function anyBidding(): Promise<boolean> {
    const n = await auction.read.auctionCount();
    for (let id = 0n; id < n; id++) {
      const [, state] = await auction.read.auction([id]);
      if (state === 1) return true;
    }
    return false;
  }

  async function describe(action: string, auctionId: bigint, who: string): Promise<DemoEvent> {
    const [positionId, , , , bidCount, winner, discountBps] = await auction.read.auction([auctionId]);
    const pos = `#${String(positionId)}`;
    switch (action) {
      case 'open':
        return { side: 'blind', kind: 'open', text: `${who} opened sealed auction ${String(auctionId)} for ${pos}.` };
      case 'bid':
        return {
          side: 'blind',
          kind: 'bid',
          text: `${who} posted a bond and a sealed bid on ${pos} (bid ${String(bidCount)}). The amount is encrypted.`,
        };
      case 'close':
        return {
          side: 'blind',
          kind: 'close',
          text: `Bidding closed on ${pos}; only minBid and winner go to the KMS.`,
        };
      case 'finalizeClose':
        return {
          side: 'blind',
          kind: 'reveal',
          text: `Revealed for ${pos}: winner ${nameOf(winner)}, discount ${fmtBps(discountBps)}. Losing bids stay sealed.`,
        };
      case 'settle':
        blindLiquidations.set(positionId, nameOf(winner));
        return {
          side: 'blind',
          kind: 'liquidated',
          text: `${who} settled ${pos} at ${fmtBps(discountBps)}: repaid the encrypted debt, received encrypted collateral.`,
        };
      case 'settleFallback':
        blindLiquidations.set(positionId, who);
        return { side: 'blind', kind: 'liquidated', text: `${who} liquidated ${pos} at the 8% fallback.` };
      case 'withdrawBond':
        return { side: 'blind', kind: 'bond', text: `${who} withdrew its bond from auction ${String(auctionId)}.` };
      default:
        return { side: 'blind', kind: action, text: `${who}: ${action} on ${pos}.` };
    }
  }

  const out = {
    generatedAt: new Date().toISOString(),
    params: {
      ltBps: LT_BPS,
      collateralPerBorrower: COLLATERAL,
      publicDiscountBps: 800,
      bots: BOTS.map((b) => ({ name: b.name, strategy: b.label })),
    },
    frames,
    summary: {
      hunterBnb,
      liquidators: winnings,
    },
  };

  if (process.env.RECORD_DEPLOYMENT_OUT !== undefined) {
    // For testing the page's live mode against a local node: same shape deploy:bsc writes.
    const dep = {
      chainId: await client.getChainId(),
      fromBlock: '0',
      oracle: oracle.address,
      market: market.address,
      blindSweep: sweep.address,
      auction: auction.address,
      publicLend: lend.address,
    };
    writeFileSync(process.env.RECORD_DEPLOYMENT_OUT, JSON.stringify(dep, null, 2) + '\n');
  }

  const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'public', 'scenario.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(out, bigintReplacer, 2) + '\n');
  console.log(`wrote ${target}: ${String(frames.length)} frames`);
}

function fmt(v: bigint, decimals: number): string {
  const s = 10n ** BigInt(decimals);
  const whole = v / s;
  const cents = ((v % s) * 100n) / s;
  return `${whole.toLocaleString('en-US')}.${cents.toString().padStart(2, '0')}`;
}

const fmtBps = (bps: number) => `${(bps / 100).toFixed(2)}%`;

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
