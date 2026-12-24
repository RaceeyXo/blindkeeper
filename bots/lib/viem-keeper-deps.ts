import {
  type Abi,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  parseAbi,
  parseEventLogs,
} from 'viem';

import type { KeeperDeps, PickDecryption } from '../keeper/core.ts';

/** Builds KeeperDeps on top of viem clients and a deployed BlindSweep. */
export function viemKeeperDeps(opts: {
  blindSweep: Address;
  blindSweepAbi: Abi;
  publicClient: PublicClient;
  walletClient: WalletClient;
  decryptPick: (pickHandle: Hex) => Promise<PickDecryption>;
  log?: (message: string) => void;
}): KeeperDeps {
  const { blindSweep, blindSweepAbi: abi, publicClient, walletClient } = opts;
  const maybeAccount = walletClient.account;
  if (maybeAccount === undefined) throw new Error('walletClient has no account');
  const account: Account = maybeAccount;

  async function send(functionName: string, args: readonly unknown[]) {
    const hash = await walletClient.writeContract({
      address: blindSweep,
      abi,
      functionName,
      args,
      account,
      chain: walletClient.chain,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
    return receipt;
  }

  async function read(functionName: string, args: readonly unknown[] = []): Promise<unknown> {
    return publicClient.readContract({ address: blindSweep, abi, functionName, args });
  }

  return {
    async positionCount() {
      const market = (await read('market')) as Address;
      return publicClient.readContract({
        address: market,
        abi: parseAbi(['function positionCount() view returns (uint256)']),
        functionName: 'positionCount',
      });
    },
    async pageSize() {
      return Number(await read('PAGE_SIZE'));
    },
    async openRequest(page) {
      const [open, requestId] = (await read('openRequest', [page])) as [boolean, bigint];
      if (!open) return null;
      const [, , , , pickHandle] = (await read('request', [requestId])) as [bigint, bigint, bigint, boolean, Hex];
      return { requestId, pickHandle };
    },
    async sweep(page) {
      const receipt = await send('sweep', [page]);
      const events = parseEventLogs({ abi, logs: receipt.logs, eventName: 'SweepRequested' });
      if (events.length === 0) throw new Error('SweepRequested not found');
      const ev = events[0];
      const { requestId, pickHandle } = ev.args as unknown as { requestId: bigint; pickHandle: Hex };
      return { requestId, pickHandle };
    },
    decryptPick: opts.decryptPick,
    async finalize(requestId, d) {
      const receipt = await send('finalize', [requestId, d.abiEncodedCleartexts, d.decryptionProof]);
      const events = parseEventLogs({ abi, logs: receipt.logs, eventName: 'SweepFinalized' });
      if (events.length === 0) throw new Error('SweepFinalized not found');
      const ev = events[0];
      const { flagged, pick, positionId } = ev.args as unknown as {
        flagged: boolean;
        pick: number;
        positionId: bigint;
      };
      return { flagged, positionId: pick === 255 ? null : positionId };
    },
    log: opts.log,
  };
}
