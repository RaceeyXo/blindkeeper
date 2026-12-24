/**
 * Verifies every BlindKeeper contract on BscScan (testnet) from deployments/bsc-testnet.json.
 *
 *   npm run deploy:bsc && npm run verify:bsc      # needs ETHERSCAN_API_KEY (an Etherscan v2 key covers BSC)
 *
 * Constructor arguments come from the deployment file, which deploy:bsc writes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import hre from 'hardhat';
import { verifyContract } from '@nomicfoundation/hardhat-verify/verify';

interface Deployment {
  deployer: string;
  ltBps: number;
  initialPrice: string;
  auctionParams: { biddingPeriod: string; settleWindow: string; bondWei: string };
  cBNB: string;
  debtTokenSource: 'zama' | 'demo';
  debtToken: string;
  oracle: string;
  market: string;
  blindSweep: string;
  auction: string;
  publicBNB: string;
  publicUSD: string;
  publicLend: string;
}

async function main(): Promise<void> {
  const file = join(import.meta.dirname, '..', 'deployments', 'bsc-testnet.json');
  const d = JSON.parse(readFileSync(file, 'utf8')) as Deployment;
  const a = d.auctionParams;

  // Zama's cUSDCMock and USDCMock are theirs and already deployed; only our own contracts are verified here.
  const demo = d.debtTokenSource === 'demo';
  const targets: [string, string, unknown[]][] = [
    ['contracts/tokens/ConfidentialBNB.sol:ConfidentialBNB', d.cBNB, []],
    ...(demo
      ? [['contracts/tokens/ConfidentialUSD.sol:ConfidentialUSD', d.debtToken, []] as [string, string, unknown[]]]
      : []),
    ['contracts/MockOracle.sol:MockOracle', d.oracle, [d.deployer, BigInt(d.initialPrice)]],
    ['contracts/LendingMarket.sol:LendingMarket', d.market, [d.deployer, d.cBNB, d.debtToken, d.oracle, d.ltBps]],
    ['contracts/BlindSweep.sol:BlindSweep', d.blindSweep, [d.market]],
    [
      'contracts/SealedAuction.sol:SealedAuction',
      d.auction,
      [d.deployer, d.market, BigInt(a.biddingPeriod), BigInt(a.settleWindow), BigInt(a.bondWei)],
    ],
    ['contracts/public/DemoERC20.sol:DemoERC20', d.publicBNB, ['Demo BNB', 'BNB']],
    ...(demo
      ? [['contracts/public/DemoERC20.sol:DemoERC20', d.publicUSD, ['Demo USD', 'USD']] as [string, string, unknown[]]]
      : []),
    ['contracts/public/PublicLend.sol:PublicLend', d.publicLend, [d.publicBNB, d.publicUSD, d.oracle, d.ltBps]],
  ];

  let failed = 0;
  for (const [contract, address, constructorArgs] of targets) {
    try {
      await verifyContract({ address, contract, constructorArgs, provider: 'etherscan' }, hre);
      console.log(`verified  ${contract}  ${address}`);
    } catch (e) {
      failed += 1;
      console.error(`FAILED    ${contract}  ${address}: ${String(e).split('\n')[0]}`);
    }
  }
  if (failed > 0) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
