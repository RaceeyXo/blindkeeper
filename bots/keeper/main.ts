/**
 * BlindKeeper keeper bot (BSC testnet).
 *
 *   BLINDSWEEP_ADDRESS=0x... npm run keeper            # loop forever
 *   BLINDSWEEP_ADDRESS=0x... KEEPER_ONCE=1 npm run keeper
 *
 * Each round walks the market in BlindSweep windows (MAX_BATCH positions), publicly decrypts each pick through the
 * Zama relayer, and finalizes it on chain. Decrypts nothing but pick.
 */
import { getAddress } from 'viem';

import { artifact, connectBscTestnet, env } from '../lib/bsc.ts';
import { viemKeeperDeps } from '../lib/viem-keeper-deps.ts';
import { runRound } from './core.ts';

async function main(): Promise<void> {
  const blindSweep = getAddress(env('BLINDSWEEP_ADDRESS'));
  const intervalMs = Number(process.env.KEEPER_INTERVAL_MS ?? '30000');
  const once = process.env.KEEPER_ONCE === '1';

  const bsc = await connectBscTestnet();
  const log = (m: string) => {
    console.log(`${new Date().toISOString()} ${m}`);
  };
  const deps = viemKeeperDeps({
    blindSweep,
    blindSweepAbi: artifact('BlindSweep.sol', 'BlindSweep').abi,
    publicClient: bsc.publicClient,
    walletClient: bsc.walletClient,
    decryptPick: (h) => bsc.decryptPick(h),
    log,
  });
  log(`keeper ${bsc.account.address} watching BlindSweep ${blindSweep}`);

  for (;;) {
    const t0 = Date.now();
    try {
      const results = await runRound(deps);
      const flagged = results.flatMap((r) => r.flagged);
      const sweeps = results.reduce((a, r) => a + r.sweeps, 0);
      log(
        `round: ${String(results.length)} window(s), ${String(sweeps)} sweep(s), flagged [${flagged.join(', ')}] in ${String(Date.now() - t0)}ms`,
      );
    } catch (e) {
      log(`round failed: ${String(e)}`);
      if (once) throw e;
    }
    if (once) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
