/**
 * Keeper core: walks the market in BlindSweep windows, publicly decrypts each pick, and finalizes it on chain.
 * Transport-agnostic: everything chain-specific comes in through `KeeperDeps`, so tests run the same code against
 * the Hardhat mock and `main.ts` runs it against BSC testnet.
 *
 * Decryption rule: the keeper decrypts nothing but BlindSweep's `pick` (public decryption).
 */

export type Hex = `0x${string}`;

export const NONE = 255;

export interface PickDecryption {
  pick: number;
  abiEncodedCleartexts: Hex;
  decryptionProof: Hex;
}

export interface SweepRequest {
  requestId: bigint;
  pickHandle: Hex;
}

export interface FinalizeResult {
  flagged: boolean;
  /** Market position id, or null when pick was NONE. */
  positionId: bigint | null;
}

export interface KeeperDeps {
  positionCount(): Promise<bigint>;
  maxBatch(): Promise<number>;
  sweep(start: bigint, count: bigint): Promise<SweepRequest>;
  decryptPick(pickHandle: Hex): Promise<PickDecryption>;
  finalize(requestId: bigint, decryption: PickDecryption): Promise<FinalizeResult>;
  log?: (message: string) => void;
}

export interface WindowResult {
  start: bigint;
  count: bigint;
  /** Positions flagged in this window, in order. */
  flagged: bigint[];
  /** Number of sweep transactions used. */
  sweeps: number;
  /** True if the last pick was NONE (window clear) rather than a stale result or the iteration cap. */
  clear: boolean;
}

/** Splits [0, n) into windows of at most `batch`. */
export function windows(n: bigint, batch: number): [bigint, bigint][] {
  if (batch <= 0) throw new Error('batch must be positive');
  const out: [bigint, bigint][] = [];
  const b = BigInt(batch);
  for (let start = 0n; start < n; start += b) out.push([start, n - start < b ? n - start : b]);
  return out;
}

/** One sweep -> public decryption -> finalize cycle. */
export async function sweepOnce(deps: KeeperDeps, start: bigint, count: bigint) {
  const req = await deps.sweep(start, count);
  const decryption = await deps.decryptPick(req.pickHandle);
  const result = await deps.finalize(req.requestId, decryption);
  return { ...req, pick: decryption.pick, ...result };
}

/**
 * Sweeps a window until it is clear. Flagged positions are skipped by BlindSweep, so each flag lets the next sweep
 * surface the next unhealthy position. Stops on NONE, on a stale result (not flagged), or after `maxSweeps`.
 */
export async function sweepWindow(
  deps: KeeperDeps,
  start: bigint,
  count: bigint,
  maxSweeps = Number(count) + 1,
): Promise<WindowResult> {
  const flagged: bigint[] = [];
  for (let sweeps = 1; sweeps <= maxSweeps; sweeps++) {
    const r = await sweepOnce(deps, start, count);
    if (r.pick === NONE) return { start, count, flagged, sweeps, clear: true };
    if (!r.flagged || r.positionId === null) {
      deps.log?.(`window ${String(start)}+${String(count)}: pick ${String(r.pick)} was stale, retry next round`);
      return { start, count, flagged, sweeps, clear: false };
    }
    deps.log?.(`window ${String(start)}+${String(count)}: flagged position ${String(r.positionId)}`);
    flagged.push(r.positionId);
  }
  return { start, count, flagged, sweeps: maxSweeps, clear: false };
}

/** One full pass over the market. */
export async function runRound(deps: KeeperDeps): Promise<WindowResult[]> {
  const n = await deps.positionCount();
  const batch = await deps.maxBatch();
  const results: WindowResult[] = [];
  for (const [start, count] of windows(n, batch)) results.push(await sweepWindow(deps, start, count));
  return results;
}
