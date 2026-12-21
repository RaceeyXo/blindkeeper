/**
 * The hunter heatmap: what a liquidation hunter can learn from each market by reading the chain.
 *
 * PublicLend (transparent): every position's collateral, debt and exact liquidation price. Bucketing by price gives
 * the hunter a map of how much debt becomes liquidatable at each price level, and the profit waiting there.
 *
 * LendingMarket (BlindKeeper): owners, last-update blocks and flags are public; collateral and debt are opaque
 * handles. There is no price map to draw: the only liquidation signal is a flag, which appears when BlindSweep
 * finds the position unhealthy, i.e. when it is being liquidated anyway.
 *
 * Output is plain JSON-able data for the demo page (Phase 4).
 */
import type { Abi, Address, PublicClient } from 'viem';

export const PRICE_DECIMALS = 8;
export const TOKEN_UNIT = 10n ** 6n;
export const PUBLIC_DISCOUNT_BPS = 800n;

export interface PublicPosition {
  owner: Address;
  collateral: bigint;
  debt: bigint;
  /** 8 decimals; 0 when there is no debt. */
  liquidationPrice: bigint;
}

export interface HeatmapBucket {
  /** Upper bound, 8 decimals. A position lands here if it turns liquidatable as the price falls through (low, high]. */
  priceHigh: bigint;
  /** Lower bound, 8 decimals. */
  priceLow: bigint;
  positions: number;
  /** Debt that becomes liquidatable when the price enters this bucket (6 decimals). */
  debtAtRisk: bigint;
  /** What liquidators earn there at the 8% discount (6 decimals, USD). */
  hunterProfit: bigint;
}

export interface PublicHeatmap {
  market: 'PublicLend';
  price: bigint;
  /** Already liquidatable at the current price. */
  liquidatableNow: { positions: number; debtAtRisk: bigint; hunterProfit: bigint };
  buckets: HeatmapBucket[];
  positions: PublicPosition[];
}

export interface BlindPosition {
  id: bigint;
  owner: Address;
  lastUpdateBlock: bigint;
  flagged: boolean;
}

export interface BlindHeatmap {
  market: 'BlindKeeper';
  price: bigint;
  /** Nothing to bucket: amounts are encrypted. */
  buckets: null;
  flagged: bigint[];
  positions: BlindPosition[];
}

const ORACLE_ABI = [
  { type: 'function', name: 'price', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const;

const readPrice = (client: PublicClient, oracle: Address): Promise<bigint> =>
  client.readContract({ address: oracle, abi: ORACLE_ABI, functionName: 'price' });

const profitOf = (debt: bigint) => (debt * PUBLIC_DISCOUNT_BPS) / 10_000n;

/**
 * Buckets positions by liquidation price below the current price, in `count` steps of `step` (8 decimals).
 * Positions with no debt are ignored; positions already at or above their liquidation price count as "now".
 */
export function bucketize(positions: PublicPosition[], price: bigint, step: bigint, count: number): PublicHeatmap {
  if (step <= 0n || count <= 0) throw new Error('step and count must be positive');
  const buckets: HeatmapBucket[] = Array.from({ length: count }, (_, i) => ({
    priceHigh: price - BigInt(i) * step,
    priceLow: price - BigInt(i + 1) * step,
    positions: 0,
    debtAtRisk: 0n,
    hunterProfit: 0n,
  }));
  const now = { positions: 0, debtAtRisk: 0n, hunterProfit: 0n };

  for (const p of positions) {
    if (p.debt === 0n) continue;
    if (p.liquidationPrice > price) {
      now.positions += 1;
      now.debtAtRisk += p.debt;
      now.hunterProfit += profitOf(p.debt);
      continue;
    }
    // Liquidatable once the price drops below p.liquidationPrice: bucket whose (low, high] contains it.
    const i = Number((price - p.liquidationPrice) / step);
    if (i >= count) continue;
    buckets[i].positions += 1;
    buckets[i].debtAtRisk += p.debt;
    buckets[i].hunterProfit += profitOf(p.debt);
  }
  return { market: 'PublicLend', price, liquidatableNow: now, buckets, positions };
}

/** Reads every PublicLend position. */
export async function scanPublicLend(
  client: PublicClient,
  publicLend: Address,
  abi: Abi,
): Promise<{ price: bigint; positions: PublicPosition[] }> {
  const read = (functionName: string, args: readonly unknown[] = []) =>
    client.readContract({ address: publicLend, abi, functionName, args });
  const oracle = (await read('oracle')) as Address;
  const price = await readPrice(client, oracle);
  const n = (await read('ownerCount')) as bigint;
  const positions: PublicPosition[] = [];
  for (let i = 0n; i < n; i++) {
    const owner = (await read('owners', [i])) as Address;
    const [collateral, debt] = (await read('positions', [owner])) as readonly [bigint, bigint];
    const liquidationPrice = (await read('liquidationPrice', [owner])) as bigint;
    positions.push({ owner, collateral, debt, liquidationPrice });
  }
  return { price, positions };
}

/** Reads everything a hunter can see in the BlindKeeper market. */
export async function scanBlindMarket(client: PublicClient, market: Address, abi: Abi): Promise<BlindHeatmap> {
  const read = (functionName: string, args: readonly unknown[] = []) =>
    client.readContract({ address: market, abi, functionName, args });
  const oracle = (await read('oracle')) as Address;
  const price = await readPrice(client, oracle);
  const n = (await read('positionCount')) as bigint;
  const positions: BlindPosition[] = [];
  for (let id = 0n; id < n; id++) {
    const [owner, , , lastUpdateBlock, flagged] = (await read('positionInfo', [id])) as readonly [
      Address,
      unknown,
      unknown,
      bigint,
      boolean,
    ];
    positions.push({ id, owner, lastUpdateBlock, flagged });
  }
  return {
    market: 'BlindKeeper',
    price,
    buckets: null,
    flagged: positions.filter((p) => p.flagged).map((p) => p.id),
    positions,
  };
}

/** JSON.stringify replacer for bigint. */
export const bigintReplacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
