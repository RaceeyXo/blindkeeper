/**
 * Sets the shared MockOracle price on a BSC testnet deployment (moves both markets).
 *
 *   npm run price:bsc -- 540
 */
import { artifact, connectBscTestnet, deployment } from '../bots/lib/bsc.ts';

async function main(): Promise<void> {
  const dollars = process.argv[2] as string | undefined;
  if (dollars === undefined || !/^\d+(\.\d{1,8})?$/.test(dollars)) throw new Error('usage: npm run price:bsc -- <usd>');
  const [whole, frac = ''] = dollars.split('.');
  const price = BigInt(whole) * 10n ** 8n + BigInt(frac.padEnd(8, '0'));

  const d = deployment();
  const { publicClient, walletClient } = await connectBscTestnet();
  const hash = await walletClient.writeContract({
    address: d.oracle,
    abi: artifact('MockOracle.sol', 'MockOracle').abi,
    functionName: 'setPrice',
    args: [price],
  });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`BNB = $${dollars} (block ${String(r.blockNumber)}, ${hash})`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
