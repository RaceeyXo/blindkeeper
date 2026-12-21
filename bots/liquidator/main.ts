/**
 * BlindKeeper liquidator bot (BSC testnet). Run two with different keys and strategies to see them compete:
 *
 *   LIQUIDATOR_KEY_VAR=LIQUIDATOR_A_KEY LIQUIDATOR_STRATEGY=fixed:300 npm run liquidator
 *   LIQUIDATOR_KEY_VAR=LIQUIDATOR_B_KEY LIQUIDATOR_STRATEGY=random:200-900 npm run liquidator
 *
 * Addresses come from deployments/bsc-testnet.json (npm run deploy:bsc). Each bot needs tBNB for gas and bonds,
 * and cUSD (it calls the cUSD faucet and approves the market on start).
 */
import { parseAbi } from 'viem';

import { artifact, connectBscTestnet, deployment } from '../lib/bsc.ts';
import { parseStrategy, tick } from './core.ts';

const UNIT = 10n ** 6n;

async function main(): Promise<void> {
  const keyVar = process.env.LIQUIDATOR_KEY_VAR ?? 'PRIVATE_KEY';
  const strategySpec = process.env.LIQUIDATOR_STRATEGY ?? 'fixed:500';
  const intervalMs = Number(process.env.LIQUIDATOR_INTERVAL_MS ?? '15000');
  const once = process.env.LIQUIDATOR_ONCE === '1';

  const d = deployment();
  const bsc = await connectBscTestnet(keyVar);
  const log = (m: string) => {
    console.log(`${new Date().toISOString()} [${bsc.account.address.slice(0, 8)} ${strategySpec}] ${m}`);
  };

  // Float: 100,000 cUSD from the demo faucet, and the market as cUSD operator (it pulls the debt on settle).
  const cUSD = d.cUSD;
  const tokenAbi = parseAbi([
    'function mint(address to, uint64 amount)',
    'function setOperator(address operator, uint48 until)',
  ]);
  for (const [functionName, args] of [
    ['mint', [bsc.account.address, 100_000n * UNIT]],
    ['setOperator', [d.market, 2 ** 47]],
  ] as const) {
    const hash = await bsc.walletClient.writeContract({ address: cUSD, abi: tokenAbi, functionName, args });
    await bsc.publicClient.waitForTransactionReceipt({ hash });
  }
  log('funded with 100,000 cUSD and approved the market');

  const deps = {
    publicClient: bsc.publicClient,
    walletClient: bsc.walletClient,
    market: d.market,
    marketAbi: artifact('LendingMarket.sol', 'LendingMarket').abi,
    auction: d.auction,
    auctionAbi: artifact('SealedAuction.sol', 'SealedAuction').abi,
    strategy: parseStrategy(strategySpec),
    encryptDiscount: (bps: number) => bsc.encryptOne('uint16', bps, d.auction),
    decryptReveal: (minBid: `0x${string}`, winner: `0x${string}`) => bsc.decryptPublicWithProof([minBid, winner]),
    log,
  };

  for (;;) {
    try {
      await tick(deps);
    } catch (e) {
      log(`tick failed: ${String(e)}`);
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
