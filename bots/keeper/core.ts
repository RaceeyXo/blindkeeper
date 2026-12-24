/**
 * Keeper core: walks the market in BlindSweep pages, publicly decrypts each pick, and finalizes it on chain.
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
  pageSize(): Promise<number>;
  /** The page's unfinalized request (anyone's), or null. BlindSweep refuses a new sweep of the page until it is finalized. */
  openRequest(page: bigint): Promise<SweepRequest | null>;
  sweep(page: bigint): Promise<SweepRequest>;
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
  /** True if the last pick was NONE (window clear) rather than an unflagged pick or the iteration cap. */
  clear: boolean;
}

/** The [start, count) of every BlindSweep page. Mirrors `BlindSweep.pageWindow`: the last page absorbs the remainder. */
export function pages(n: bigint, pageSize: number): [bigint, bigint][] {
  if (pageSize <= 0) throw new Error('pageSize must be positive');
  const out: [bigint, bigint][] = [];
  const size = BigInt(pageSize);
  if (n === 0n) return out;
  const total = n < size ? 1n : n / size;
  for (let p = 0n; p < total; p++) out.push([p * size, p === total - 1n ? n - p * size : size]);
  return out;
}

/**
 * One sweep -> public decryption -> finalize cycle. If someone else left the page's last request open, finalize that
 * one instead: it may already have been decrypted, and finalizing it turns that pick into a public flag (D-023).
 */
export async function sweepOnce(deps: KeeperDeps, page: bigint) {
  const open = await deps.openRequest(page);
  if (open !== null) deps.log?.(`page ${String(page)}: finalizing open request ${String(open.requestId)}`);
  const req = open ?? (await deps.sweep(page));
  const decryption = await deps.decryptPick(req.pickHandle);
  const result = await deps.finalize(req.requestId, decryption);
  return { ...req, pick: decryption.pick, ...result };
}

/**
 * Sweeps a page until it is clear. Flagged positions are skipped by BlindSweep, so each flag lets the next sweep
 * surface another unhealthy position (picked from an encrypted random offset, so not in index order). Stops on NONE,
 * on a pick that was not flagged (an old open request whose position was flagged since), or after `maxSweeps`.
 */
export async function sweepWindow(
  deps: KeeperDeps,
  page: bigint,
  start: bigint,
  count: bigint,
  maxSweeps = Number(count) + 2, // + an open request left by someone else, + the final NONE
): Promise<WindowResult> {
  const flagged: bigint[] = [];
  for (let sweeps = 1; sweeps <= maxSweeps; sweeps++) {
    const r = await sweepOnce(deps, page);
    if (r.pick === NONE) return { start, count, flagged, sweeps, clear: true };
    if (!r.flagged || r.positionId === null) {
      deps.log?.(`window ${String(start)}+${String(count)}: pick ${String(r.pick)} not flagged, retry next round`);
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
  const size = await deps.pageSize();
  const results: WindowResult[] = [];
  for (const [page, [start, count]] of pages(n, size).entries())
    results.push(await sweepWindow(deps, BigInt(page), start, count));
  return results;
}
