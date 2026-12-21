/**
 * Prints the hunter heatmap for both markets of a BSC testnet deployment (deployments/bsc-testnet.json).
 *
 *   npm run heatmap                       # $25 buckets, 20 of them
 *   HEATMAP_STEP_USD=10 HEATMAP_BUCKETS=40 npm run heatmap
 */
import { createPublicClient, defineChain, http } from 'viem';
import { bscTestnet } from 'viem/chains';

import { bigintReplacer, bucketize, scanBlindMarket, scanPublicLend } from '../bots/hunter/heatmap.ts';
import { artifact, deployment, env } from '../bots/lib/bsc.ts';

async function main(): Promise<void> {
  const d = deployment();
  const chain = defineChain({ ...bscTestnet, rpcUrls: { default: { http: [env('BSC_TESTNET_RPC_URL')] } } });
  const client = createPublicClient({ chain, transport: http() });
  const step = BigInt(process.env.HEATMAP_STEP_USD ?? '25') * 10n ** 8n;
  const count = Number(process.env.HEATMAP_BUCKETS ?? '20');

  const pub = await scanPublicLend(client, d.publicLend, artifact('public/PublicLend.sol', 'PublicLend').abi);
  const blind = await scanBlindMarket(client, d.market, artifact('LendingMarket.sol', 'LendingMarket').abi);
  console.log(
    JSON.stringify(
      { publicLend: bucketize(pub.positions, pub.price, step, count), blindKeeper: blind },
      bigintReplacer,
      2,
    ),
  );
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
