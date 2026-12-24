import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import type { PublicClient, WalletClient } from 'viem';

import { checkDebtToken, mintAndWrap } from '../bots/lib/zama-tokens.ts';

/**
 * The BSC testnet debt-token path (D-024) on local stand-ins for Zama's tokens: MockUSDC (USDCMock) and
 * MockConfidentialUSDC (cUSDCMock, OpenZeppelin's ERC7984ERC20Wrapper). Uses the same checkDebtToken and mintAndWrap
 * that deploy:bsc and the liquidator bots use on testnet.
 */
void describe('Zama debt token (cUSDCMock path, local mocks)', async function () {
  const { fhevm, viem } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner, alice, auction, liquidator] = wallets;
  const publicClient = await viem.getPublicClient();
  type Wallet = (typeof wallets)[number];

  const UNIT = 10n ** 6n;
  const USD = 10n ** 8n;
  // Hardhat's viem clients are viem clients with extras; the shared helpers take the plain types.
  const pc = publicClient as unknown as PublicClient;
  const wc = (w: Wallet) => w as unknown as WalletClient;

  async function setup() {
    const usdc = await viem.deployContract('MockUSDC');
    const cUSDC = await viem.deployContract('MockConfidentialUSDC', [usdc.address]);
    const cBNB = await viem.deployContract('ConfidentialBNB');
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * USD]);
    const market = await viem.deployContract('LendingMarket', [
      owner.account.address,
      cBNB.address,
      cUSDC.address,
      oracle.address,
      8000,
    ]);
    const sweep = await viem.deployContract('BlindSweep', [market.address]);
    await market.write.setBlindSweep([sweep.address]);
    await market.write.setAuction([auction.account.address]);
    return { usdc, cUSDC, cBNB, oracle, market, sweep };
  }
  type Env = Awaited<ReturnType<typeof setup>>;

  async function balance(token: Env['cUSDC'] | Env['cBNB'], user: Wallet) {
    return fhevm.helpers.decryptUint64({
      euint64: await token.read.confidentialBalanceOf([user.account.address]),
      contractAddress: token.address,
      userAddress: user.account.address,
    });
  }

  async function op(env: Env, user: Wallet, fn: 'deposit' | 'borrow', value: bigint) {
    const e = await fhevm.helpers.encryptUint64({
      value,
      contractAddress: env.market.address,
      userAddress: user.account.address,
    });
    await env.market.write[fn]([e.externalEuint64, e.inputProof], { account: user.account });
  }

  void it('checkDebtToken accepts the wrapper and refuses a paused one or the wrong underlying', async function () {
    const env = await setup();
    const info = await checkDebtToken(pc, env.cUSDC.address, env.usdc.address);
    assert.equal(info.symbol, 'cUSDCMock');
    assert.equal(info.decimals, 6);

    await assert.rejects(checkDebtToken(pc, env.cUSDC.address, alice.account.address), /underlying is/);
    await env.cUSDC.write.setPaused([true]);
    await assert.rejects(checkDebtToken(pc, env.cUSDC.address, env.usdc.address), /paused/);
  });

  void it('USDCMock stand-in caps one mint at 1,000,000; mintAndWrap splits larger amounts', async function () {
    const env = await setup();
    await viem.assertions.revertWithCustomError(
      env.usdc.write.mint([owner.account.address, 1_000_000n * UNIT + 1n]),
      env.usdc,
      'MintTooLarge',
    );
    const hashes = await mintAndWrap(
      pc,
      wc(owner),
      env.market.address,
      1_500_000n * UNIT,
      env.cUSDC.address,
      env.usdc.address,
    );
    assert.equal(hashes.length, 4); // mint 1,000,000 + mint 500,000 + approve + wrap
    // The wrapper holds the underlying 1:1 (public ERC-20 balance).
    assert.equal(await env.usdc.read.balanceOf([env.cUSDC.address]), 1_500_000n * UNIT);
  });

  void it('borrow, flag and a sealed-auction settlement all work with the wrapper as debt token', async function () {
    const env = await setup();
    await mintAndWrap(pc, wc(owner), env.market.address, 1_000_000n * UNIT, env.cUSDC.address, env.usdc.address);

    // Alice deposits 10 cBNB and borrows $4,000 of cUSDCMock.
    await env.cBNB.write.mint([alice.account.address, 10n * UNIT]);
    await env.cBNB.write.setOperator([env.market.address, 2 ** 47], { account: alice.account });
    await op(env, alice, 'deposit', 10n * UNIT);
    await op(env, alice, 'borrow', 4_000n * UNIT);
    assert.equal(await balance(env.cUSDC, alice), 4_000n * UNIT);

    // Price drop, sweep, flag.
    await env.oracle.write.setPrice([450n * USD]);
    await env.sweep.write.sweep([0n]);
    const [, , , , h] = await env.sweep.read.request([0n]);
    const d = await fhevm.helpers.decryptPublicUint8WithSignatures({ euint8: h });
    await env.sweep.write.finalize([
      0n,
      d.checkSignaturesArgs.abiEncodedCleartexts,
      d.checkSignaturesArgs.decryptionProof,
    ]);

    // The liquidator gets cUSDCMock the testnet way and makes the market its operator.
    await mintAndWrap(
      pc,
      wc(liquidator),
      liquidator.account.address,
      10_000n * UNIT,
      env.cUSDC.address,
      env.usdc.address,
    );
    await env.cUSDC.write.setOperator([env.market.address, 2 ** 47], { account: liquidator.account });

    const tx = await env.market.write.liquidate([0n, liquidator.account.address, 500], { account: auction.account });
    const hcu = await fhevm.computeTransactionHCU(tx);
    console.log(`      settle with cUSDCMock stand-in: ${String(hcu.globalHCU)} HCU, depth ${String(hcu.maxHCUDepth)}`);
    assert.ok(hcu.globalHCU <= 20_000_000 && hcu.maxHCUDepth <= 5_000_000);

    // $4,000 * 1.05 / $450 = 9.333333 BNB; the liquidator paid the $4,000 debt.
    assert.equal(await balance(env.cBNB, liquidator), 9_333_333n);
    assert.equal(await balance(env.cUSDC, liquidator), 6_000n * UNIT);
  });

  void it('a paused wrapper makes market calls revert (why DEBT_TOKEN=demo exists)', async function () {
    const env = await setup();
    await mintAndWrap(pc, wc(owner), env.market.address, 1_000_000n * UNIT, env.cUSDC.address, env.usdc.address);
    await env.cBNB.write.mint([alice.account.address, 10n * UNIT]);
    await env.cBNB.write.setOperator([env.market.address, 2 ** 47], { account: alice.account });
    await op(env, alice, 'deposit', 10n * UNIT);

    await env.cUSDC.write.setPaused([true]);
    await assert.rejects(op(env, alice, 'borrow', 1_000n * UNIT));
  });
});
