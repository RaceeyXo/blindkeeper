/**
 * Deploys the Phase 2 stack to BSC testnet: cBNB, cUSD, MockOracle ($600), LendingMarket (LT 80%), BlindSweep.
 * Wires BlindSweep into the market and seeds the market with 1,000,000 cUSD of liquidity.
 *
 *   npm run compile && npm run deploy:bsc
 *
 * Writes the addresses to deployments/bsc-testnet.json (gitignored) and prints them.
 * The auction is not set: SealedAuction arrives in Phase 3 (setAuction can be called once, later).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Abi, Address, Hex } from 'viem';

import { artifact, connectBscTestnet } from '../bots/lib/bsc.ts';

const UNIT = 10n ** 6n;
const USD = 10n ** 8n;
const LT_BPS = 8000;

async function main(): Promise<void> {
  const { account, publicClient, walletClient } = await connectBscTestnet();
  console.log(`Deployer ${account.address}`);

  async function deploy(path: string, name: string, args: readonly unknown[] = []): Promise<Address> {
    const { abi, bytecode } = artifact(path, name);
    const hash = await walletClient.deployContract({ abi, bytecode, args });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.contractAddress == null) throw new Error(`${name} deployment failed`);
    console.log(`${name.padEnd(16)} ${r.contractAddress}  gas ${String(r.gasUsed)}`);
    return r.contractAddress;
  }

  async function call(address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<Hex> {
    const hash = await walletClient.writeContract({ address, abi, functionName, args });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${functionName} reverted`);
    return hash;
  }

  const cBNB = await deploy('tokens/ConfidentialBNB.sol', 'ConfidentialBNB');
  const cUSD = await deploy('tokens/ConfidentialUSD.sol', 'ConfidentialUSD');
  const oracle = await deploy('MockOracle.sol', 'MockOracle', [account.address, 600n * USD]);
  const market = await deploy('LendingMarket.sol', 'LendingMarket', [account.address, cBNB, cUSD, oracle, LT_BPS]);
  const blindSweep = await deploy('BlindSweep.sol', 'BlindSweep', [market]);

  await call(market, artifact('LendingMarket.sol', 'LendingMarket').abi, 'setBlindSweep', [blindSweep]);
  await call(cUSD, artifact('tokens/ConfidentialUSD.sol', 'ConfidentialUSD').abi, 'mint', [market, 1_000_000n * UNIT]);

  const out = { chainId: 97, deployedAt: new Date().toISOString(), cBNB, cUSD, oracle, market, blindSweep };
  const dir = join(import.meta.dirname, '..', 'deployments');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bsc-testnet.json'), JSON.stringify(out, null, 2) + '\n');
  console.log(`\nWrote deployments/bsc-testnet.json. Keeper: BLINDSWEEP_ADDRESS=${blindSweep} npm run keeper`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
