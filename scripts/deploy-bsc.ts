/**
 * Deploys BlindKeeper to BSC testnet: cBNB, MockOracle ($600), LendingMarket (LT 80%), BlindSweep, SealedAuction,
 * and the transparent twin (DemoERC20 BNB + PublicLend, sharing the same oracle).
 * Wires the sweep and the auction into the market and seeds both markets with 1,000,000 USD of liquidity.
 *
 * Debt token (D-024), env DEBT_TOKEN:
 *   zama (default): Zama's cUSDCMock. Checked first (6 decimals, rate 1, underlying USDCMock, not paused); the market
 *                   is funded by minting USDCMock and wrapping it. The twin lends USDCMock itself.
 *   demo:           BlindKeeper's own ConfidentialUSD and a DemoERC20 USD, as before. Fallback if Zama's is paused.
 *
 *   npm run compile && npm run deploy:bsc
 *
 * Writes the addresses to deployments/bsc-testnet.json (gitignored) and web/public/deployment.json (the demo page's
 * live mode), and prints them.
 * Auction timing (env, seconds): AUCTION_BIDDING_PERIOD (default 120), AUCTION_SETTLE_WINDOW (default 300);
 * AUCTION_BOND_WEI (default 0.001 tBNB).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Abi, Address, Hex } from 'viem';

import { artifact, connectBscTestnet } from '../bots/lib/bsc.ts';
import { ZAMA_USDC_MOCK, checkDebtToken, mintAndWrap, usdcMockAbi } from '../bots/lib/zama-tokens.ts';

const UNIT = 10n ** 6n;
const USD = 10n ** 8n;
const LT_BPS = 8000;

async function main(): Promise<void> {
  const source = process.env.DEBT_TOKEN ?? 'zama';
  if (source !== 'zama' && source !== 'demo') throw new Error(`DEBT_TOKEN must be zama or demo, got ${source}`);
  const { account, publicClient, walletClient } = await connectBscTestnet();
  console.log(`Deployer ${account.address}, debt token: ${source}`);
  // Check Zama's tokens before spending gas on anything.
  const zama = source === 'zama' ? await checkDebtToken(publicClient) : null;
  if (zama !== null) console.log(`Debt token ${zama.symbol} ${zama.debtToken} (underlying ${zama.debtUnderlying})`);
  const fromBlock = await publicClient.getBlockNumber();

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
  const debtToken = zama?.debtToken ?? (await deploy('tokens/ConfidentialUSD.sol', 'ConfidentialUSD'));
  const oracle = await deploy('MockOracle.sol', 'MockOracle', [account.address, 600n * USD]);
  const market = await deploy('LendingMarket.sol', 'LendingMarket', [account.address, cBNB, debtToken, oracle, LT_BPS]);
  const blindSweep = await deploy('BlindSweep.sol', 'BlindSweep', [market]);

  const auctionParams = {
    biddingPeriod: BigInt(process.env.AUCTION_BIDDING_PERIOD ?? '120'),
    settleWindow: BigInt(process.env.AUCTION_SETTLE_WINDOW ?? '300'),
    bondWei: BigInt(process.env.AUCTION_BOND_WEI ?? String(10n ** 15n)),
  };
  const auction = await deploy('SealedAuction.sol', 'SealedAuction', [
    account.address,
    market,
    auctionParams.biddingPeriod,
    auctionParams.settleWindow,
    auctionParams.bondWei,
  ]);

  const marketAbi = artifact('LendingMarket.sol', 'LendingMarket').abi;
  await call(market, marketAbi, 'setBlindSweep', [blindSweep]);
  await call(market, marketAbi, 'setAuction', [auction]);
  if (zama !== null) {
    await mintAndWrap(publicClient, walletClient, market, 1_000_000n * UNIT);
    console.log('Market funded: 1,000,000 USDCMock wrapped to cUSDCMock');
  } else {
    const abi = artifact('tokens/ConfidentialUSD.sol', 'ConfidentialUSD').abi;
    await call(debtToken, abi, 'mint', [market, 1_000_000n * UNIT]);
  }

  // Transparent twin: lends the same dollar in the clear (USDCMock), or a DemoERC20 USD in demo mode.
  const publicBNB = await deploy('public/DemoERC20.sol', 'DemoERC20', ['Demo BNB', 'BNB']);
  const publicUSD =
    zama !== null ? ZAMA_USDC_MOCK : await deploy('public/DemoERC20.sol', 'DemoERC20', ['Demo USD', 'USD']);
  const publicLend = await deploy('public/PublicLend.sol', 'PublicLend', [publicBNB, publicUSD, oracle, LT_BPS]);
  await call(publicUSD, zama !== null ? usdcMockAbi : artifact('public/DemoERC20.sol', 'DemoERC20').abi, 'mint', [
    publicLend,
    1_000_000n * UNIT,
  ]);

  const out = {
    chainId: 97,
    deployedAt: new Date().toISOString(),
    fromBlock: String(fromBlock),
    // Constructor inputs, for `npm run verify:bsc`.
    deployer: account.address,
    ltBps: LT_BPS,
    initialPrice: String(600n * USD),
    auctionParams: {
      biddingPeriod: String(auctionParams.biddingPeriod),
      settleWindow: String(auctionParams.settleWindow),
      bondWei: String(auctionParams.bondWei),
    },
    cBNB,
    // 'zama': Zama's cUSDCMock (not ours, not verified by verify:bsc); 'demo': our ConfidentialUSD.
    debtTokenSource: source,
    debtToken,
    debtUnderlying: zama?.debtUnderlying ?? null,
    oracle,
    market,
    blindSweep,
    auction,
    publicBNB,
    publicUSD,
    publicLend,
  };
  const dir = join(import.meta.dirname, '..', 'deployments');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bsc-testnet.json'), JSON.stringify(out, null, 2) + '\n');
  // The demo page's live mode reads the same addresses (all public).
  writeFileSync(
    join(import.meta.dirname, '..', 'web', 'public', 'deployment.json'),
    JSON.stringify(out, null, 2) + '\n',
  );
  console.log(`\nWrote deployments/bsc-testnet.json. Keeper: BLINDSWEEP_ADDRESS=${blindSweep} npm run keeper`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
