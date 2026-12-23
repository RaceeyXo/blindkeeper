import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/**
 * LendingMarket + BlindSweep in mock mode.
 *
 * Decryption rule: the tests decrypt only (a) a user's own token balances, by user decryption, and (b) BlindSweep's
 * pick, by public decryption. Position collateral and debt are never decrypted: their effects are observed through
 * balances (what a borrow paid out, what a withdraw returned) and through sweeps.
 */
void describe('LendingMarket + BlindSweep', async function () {
  const { fhevm, viem } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner, alice, bob, auction, liquidator] = wallets;
  type Wallet = (typeof wallets)[number];

  const UNIT = 10n ** 6n;
  const USD = 10n ** 8n;
  const LT_BPS = 8000;
  const FOREVER = 2n ** 48n - 1n;

  async function setup() {
    const cBNB = await viem.deployContract('ConfidentialBNB');
    const cUSD = await viem.deployContract('ConfidentialUSD');
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * USD]);
    const market = await viem.deployContract('LendingMarket', [
      owner.account.address,
      cBNB.address,
      cUSD.address,
      oracle.address,
      LT_BPS,
    ]);
    const sweep = await viem.deployContract('BlindSweep', [market.address]);
    await market.write.setBlindSweep([sweep.address]);
    await market.write.setAuction([auction.account.address]);
    // Market liquidity: 1,000,000 cUSD.
    await cUSD.write.mint([market.address, 1_000_000n * UNIT]);
    return { cBNB, cUSD, oracle, market, sweep };
  }
  type Env = Awaited<ReturnType<typeof setup>>;

  async function enc(env: Env, user: Wallet, value: bigint) {
    return fhevm.helpers.encryptUint64({
      value,
      contractAddress: env.market.address,
      userAddress: user.account.address,
    });
  }

  async function balance(token: Env['cBNB'] | Env['cUSD'], user: Wallet) {
    return fhevm.helpers.decryptUint64({
      euint64: await token.read.confidentialBalanceOf([user.account.address]),
      contractAddress: token.address,
      userAddress: user.account.address,
    });
  }

  /** Mints `bnb` cBNB to the user, approves the market on both tokens, and deposits it. */
  async function depositBnb(env: Env, user: Wallet, bnb: bigint) {
    await env.cBNB.write.mint([user.account.address, bnb * UNIT]);
    await env.cBNB.write.setOperator([env.market.address, Number(FOREVER)], { account: user.account });
    await env.cUSD.write.setOperator([env.market.address, Number(FOREVER)], { account: user.account });
    const e = await enc(env, user, bnb * UNIT);
    await env.market.write.deposit([e.externalEuint64, e.inputProof], { account: user.account });
  }

  async function borrow(env: Env, user: Wallet, usd: bigint) {
    const e = await enc(env, user, usd * UNIT);
    await env.market.write.borrow([e.externalEuint64, e.inputProof], { account: user.account });
  }

  async function repay(env: Env, user: Wallet, usd: bigint) {
    const e = await enc(env, user, usd * UNIT);
    await env.market.write.repay([e.externalEuint64, e.inputProof], { account: user.account });
  }

  async function withdraw(env: Env, user: Wallet, bnb: bigint) {
    const e = await enc(env, user, bnb * UNIT);
    await env.market.write.withdraw([e.externalEuint64, e.inputProof], { account: user.account });
  }

  /** Sweeps a page, publicly decrypts pick, finalizes. Returns the pick and whether a position was flagged. */
  async function sweepAndFinalize(env: Env, page: bigint, beforeFinalize?: () => Promise<void>) {
    await env.sweep.write.sweep([page]);
    const requestId = (await env.sweep.read.requestCount()) - 1n;
    const [, , , , pickHandle] = await env.sweep.read.request([requestId]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint8WithSignatures({
      euint8: pickHandle,
    });
    if (beforeFinalize) await beforeFinalize();
    await env.sweep.write.finalize([
      requestId,
      checkSignaturesArgs.abiEncodedCleartexts,
      checkSignaturesArgs.decryptionProof,
    ]);
    return clearValue;
  }

  async function isFlagged(env: Env, id: bigint) {
    const [, , , , flagged] = await env.market.read.positionInfo([id]);
    return flagged;
  }

  // ---------------------------------------------------------------------------------------------------------------

  void describe('deposit and borrow', function () {
    void it('pays out a borrow within the limit', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n); // $6,000 at $600, limit $4,800

      await borrow(env, alice, 4_800n);

      assert.equal(await balance(env.cUSD, alice), 4_800n * UNIT);
      assert.equal(await balance(env.cBNB, alice), 0n);
    });

    void it('moves zero (no revert) for a borrow over the limit', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);

      await borrow(env, alice, 4_800n + 1n);

      assert.equal(await balance(env.cUSD, alice), 0n);
    });

    void it('does not record debt when the market lacks liquidity', async function () {
      const cBNB = await viem.deployContract('ConfidentialBNB');
      const cUSD = await viem.deployContract('ConfidentialUSD');
      const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * USD]);
      const market = await viem.deployContract('LendingMarket', [
        owner.account.address,
        cBNB.address,
        cUSD.address,
        oracle.address,
        LT_BPS,
      ]);
      const sweep = await viem.deployContract('BlindSweep', [market.address]);
      await market.write.setBlindSweep([sweep.address]);
      const env = { cBNB, cUSD, oracle, market, sweep };
      await cUSD.write.mint([market.address, 100n * UNIT]); // only $100 of liquidity
      await depositBnb(env, alice, 10n);

      await borrow(env, alice, 1_000n); // healthy, but the transfer moves zero
      assert.equal(await balance(cUSD, alice), 0n);

      // If the failed borrow had been recorded, $4,800 would now exceed the limit.
      await cUSD.write.mint([market.address, 10_000n * UNIT]);
      await borrow(env, alice, 4_800n);
      assert.equal(await balance(cUSD, alice), 4_800n * UNIT);
    });

    void it('moves zero for a deposit larger than the balance', async function () {
      const env = await setup();
      await depositBnb(env, alice, 1n);
      const e = await enc(env, alice, 5n * UNIT); // alice has 0 cBNB left
      await env.market.write.deposit([e.externalEuint64, e.inputProof], { account: alice.account });

      // Collateral is still 1 BNB: borrowing more than $480 moves zero.
      await borrow(env, alice, 481n);
      assert.equal(await balance(env.cUSD, alice), 0n);
      await borrow(env, alice, 480n);
      assert.equal(await balance(env.cUSD, alice), 480n * UNIT);
    });
  });

  void describe('withdraw and repay', function () {
    void it('allows a withdraw that keeps the position healthy, refuses one that does not', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);
      await borrow(env, alice, 2_400n); // needs 5 BNB at $600

      await withdraw(env, alice, 6n); // would leave 4 BNB: refused
      assert.equal(await balance(env.cBNB, alice), 0n);

      await withdraw(env, alice, 5n); // leaves exactly 5 BNB: allowed
      assert.equal(await balance(env.cBNB, alice), 5n * UNIT);
    });

    void it('full repay frees all collateral', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);
      await borrow(env, alice, 4_000n);

      await repay(env, alice, 4_000n);
      await withdraw(env, alice, 10n);

      assert.equal(await balance(env.cUSD, alice), 0n);
      assert.equal(await balance(env.cBNB, alice), 10n * UNIT);
    });

    void it('caps a repay at the outstanding debt', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);
      await borrow(env, alice, 1_000n);
      await env.cUSD.write.mint([alice.account.address, 9_000n * UNIT]); // alice now holds $10,000

      await repay(env, alice, 5_000n);

      assert.equal(await balance(env.cUSD, alice), 9_000n * UNIT);
    });

    void it('reverts user operations without a position', async function () {
      const env = await setup();
      const e = await enc(env, bob, 1n);
      await viem.assertions.revertWithCustomError(
        env.market.write.borrow([e.externalEuint64, e.inputProof], { account: bob.account }),
        env.market,
        'NoPosition',
      );
    });
  });

  void describe('BlindSweep', function () {
    void it('finds nobody while all positions are healthy', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);
      await borrow(env, alice, 1_000n);
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n);

      assert.equal(await sweepAndFinalize(env, 0n), 255);
      assert.equal(await isFlagged(env, 1n), false);
    });

    void it('picks and flags the unhealthy position after a price drop', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);
      await borrow(env, alice, 1_000n); // unhealthy below $125
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n); // unhealthy below $500

      await env.oracle.write.setPrice([450n * USD]);

      assert.equal(await sweepAndFinalize(env, 0n), 1);
      assert.equal(await isFlagged(env, 0n), false);
      assert.equal(await isFlagged(env, 1n), true);
    });

    void it('skips flagged positions so they do not mask the next unhealthy one', async function () {
      const env = await setup();
      await depositBnb(env, alice, 10n);
      await borrow(env, alice, 4_000n);
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n);
      await env.oracle.write.setPrice([450n * USD]); // both unhealthy

      assert.equal(await sweepAndFinalize(env, 0n), 0);
      assert.equal(await sweepAndFinalize(env, 0n), 1);
      assert.equal(await sweepAndFinalize(env, 0n), 255);
      assert.equal(await isFlagged(env, 0n), true);
      assert.equal(await isFlagged(env, 1n), true);
    });

    void it('a flagged position cannot borrow or withdraw', async function () {
      const env = await setup();
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n);
      await env.oracle.write.setPrice([450n * USD]);
      await sweepAndFinalize(env, 0n);

      const e = await enc(env, bob, 1n);
      for (const call of [
        env.market.write.borrow([e.externalEuint64, e.inputProof], { account: bob.account }),
        env.market.write.withdraw([e.externalEuint64, e.inputProof], { account: bob.account }),
      ]) {
        await viem.assertions.revertWithCustomError(call, env.market, 'PositionIsFlagged');
      }
    });

    void it('ignores a stale result when the position changed after the sweep', async function () {
      const env = await setup();
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n);
      await env.oracle.write.setPrice([450n * USD]);

      const pick = await sweepAndFinalize(env, 0n, async () => {
        await repay(env, bob, 1_000n); // bob fixes the position between sweep and finalize
      });

      assert.equal(pick, 0);
      assert.equal(await isFlagged(env, 0n), false);
    });

    void it('verifies the KMS proof and refuses double finalize', async function () {
      const env = await setup();
      await depositBnb(env, alice, 1n);
      await env.sweep.write.sweep([0n]);
      const [, , , , handle] = await env.sweep.read.request([0n]);
      const { checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint8WithSignatures({ euint8: handle });
      const forged = `0x${0n.toString(16).padStart(64, '0')}` as const;

      await assert.rejects(env.sweep.write.finalize([0n, forged, checkSignaturesArgs.decryptionProof]));
      await env.sweep.write.finalize([
        0n,
        checkSignaturesArgs.abiEncodedCleartexts,
        checkSignaturesArgs.decryptionProof,
      ]);
      await viem.assertions.revertWithCustomError(
        env.sweep.write.finalize([0n, checkSignaturesArgs.abiEncodedCleartexts, checkSignaturesArgs.decryptionProof]),
        env.sweep,
        'AlreadyFinalized',
      );
    });

    void it('sweeps whole pages only: callers cannot single out one borrower', async function () {
      const env = await setup();
      await viem.assertions.revertWithCustomError(env.sweep.write.sweep([0n]), env.sweep, 'UnknownPage');

      const covered = async () => {
        const out: [bigint, bigint][] = [];
        const total = await env.sweep.read.pageCount();
        for (let p = 0n; p < total; p++) {
          const [start, count] = await env.sweep.read.pageWindow([p]);
          out.push([start, count]);
        }
        return out;
      };
      for (let n = 1; n <= wallets.length && n <= 20; n++) {
        await depositBnb(env, wallets[n - 1], 1n);
        const got = await covered();
        // Contiguous, complete, and never fewer than 10 positions once the book has 10.
        let next = 0n;
        for (const [start, count] of got) {
          assert.equal(start, next);
          assert.ok(count >= BigInt(Math.min(n, 10)) && count <= 19n);
          next += count;
        }
        assert.equal(next, BigInt(n));
      }
      await viem.assertions.revertWithCustomError(env.sweep.write.sweep([2n]), env.sweep, 'UnknownPage');
    });
  });

  void describe('access control and liquidation', function () {
    void it('only BlindSweep may flag, only the auction may liquidate or unflag', async function () {
      const env = await setup();
      await depositBnb(env, alice, 1n);

      await viem.assertions.revertWithCustomError(env.market.write.flag([0n, 1n]), env.market, 'NotBlindSweep');
      await viem.assertions.revertWithCustomError(
        env.market.write.liquidate([0n, owner.account.address, 500]),
        env.market,
        'NotAuction',
      );
      await viem.assertions.revertWithCustomError(env.market.write.unflag([0n]), env.market, 'NotAuction');
      await viem.assertions.revertWithCustomError(
        env.market.write.liquidate([0n, liquidator.account.address, 500], { account: auction.account }),
        env.market,
        'PositionNotFlagged',
      );
    });

    void it('wiring can be set only once', async function () {
      const env = await setup();
      await viem.assertions.revertWithCustomError(
        env.market.write.setBlindSweep([owner.account.address]),
        env.market,
        'AlreadySet',
      );
      await viem.assertions.revertWithCustomError(
        env.market.write.setAuction([owner.account.address]),
        env.market,
        'AlreadySet',
      );
    });

    /** bob: 10 BNB, $4,000 debt, flagged at $450. Liquidator holds $10,000 and approved the market. */
    async function flaggedBob() {
      const env = await setup();
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n);
      await env.oracle.write.setPrice([450n * USD]);
      await sweepAndFinalize(env, 0n);
      await env.cUSD.write.mint([liquidator.account.address, 10_000n * UNIT]);
      await env.cUSD.write.setOperator([env.market.address, Number(FOREVER)], { account: liquidator.account });
      return env;
    }

    void it('liquidate: liquidator repays the debt and gets debt + discount in collateral', async function () {
      const env = await flaggedBob();

      await env.market.write.liquidate([0n, liquidator.account.address, 500], { account: auction.account });

      // $4,000 * 1.05 / $450 = 9.333333 BNB
      assert.equal(await balance(env.cBNB, liquidator), 9_333_333n);
      assert.equal(await balance(env.cUSD, liquidator), 6_000n * UNIT);
      assert.equal(await isFlagged(env, 0n), false);

      // Debt is cleared: bob can withdraw the leftover 0.666667 BNB.
      const e = await enc(env, bob, 666_667n);
      await env.market.write.withdraw([e.externalEuint64, e.inputProof], { account: bob.account });
      assert.equal(await balance(env.cBNB, bob), 666_667n);
      assert.equal(await sweepAndFinalize(env, 0n), 255);
    });

    void it('liquidate: caps the payout at the collateral', async function () {
      const env = await flaggedBob();
      await env.oracle.write.setPrice([300n * USD]); // owed would be 14 BNB

      await env.market.write.liquidate([0n, liquidator.account.address, 500], { account: auction.account });

      assert.equal(await balance(env.cBNB, liquidator), 10n * UNIT);
      assert.equal(await balance(env.cUSD, liquidator), 6_000n * UNIT);
    });

    void it('liquidate: moves nothing when the liquidator cannot pay, and the position is re-flagged', async function () {
      const env = await flaggedBob();
      const broke = owner;
      await env.cUSD.write.mint([broke.account.address, 100n * UNIT]); // $100 < $4,000 debt
      await env.cUSD.write.setOperator([env.market.address, Number(FOREVER)], { account: broke.account });

      await env.market.write.liquidate([0n, broke.account.address, 500], { account: auction.account });

      assert.equal(await balance(env.cBNB, broke), 0n);
      assert.equal(await balance(env.cUSD, broke), 100n * UNIT);
      assert.equal(await isFlagged(env, 0n), false);
      // Still unhealthy: the next sweep flags it again.
      assert.equal(await sweepAndFinalize(env, 0n), 0);
      assert.equal(await isFlagged(env, 0n), true);
    });

    /** Asserts that liquidating bob's flagged position moved nothing and released the flag. */
    async function assertSpared(env: Env) {
      await env.market.write.liquidate([0n, liquidator.account.address, 500], { account: auction.account });
      assert.equal(await balance(env.cBNB, liquidator), 0n);
      assert.equal(await balance(env.cUSD, liquidator), 10_000n * UNIT);
      assert.equal(await isFlagged(env, 0n), false);
      assert.equal(await sweepAndFinalize(env, 0n), 255);
    }

    void it('liquidate: takes nothing if the price recovered after the flag', async function () {
      const env = await flaggedBob();
      await env.oracle.write.setPrice([600n * USD]);
      await assertSpared(env);
      // The debt is still owed: withdrawing everything moves zero.
      await withdraw(env, bob, 10n);
      assert.equal(await balance(env.cBNB, bob), 0n);
    });

    void it('liquidate: takes nothing if the owner repaid while flagged', async function () {
      const env = await flaggedBob();
      await repay(env, bob, 1_000n); // $3,000 against $4,500 * 80%
      await assertSpared(env);
    });

    void it('liquidate: takes nothing if the owner topped up while flagged', async function () {
      const env = await flaggedBob();
      await depositBnb(env, bob, 5n);
      await assertSpared(env);
    });

    void it('liquidate: a token repayment that does not cure the position does not stop liquidation', async function () {
      const env = await flaggedBob();
      await repay(env, bob, 1n);
      await env.market.write.liquidate([0n, liquidator.account.address, 500], { account: auction.account });
      // $3,999 * 1.05 / $450 = 9.331 BNB
      assert.equal(await balance(env.cBNB, liquidator), 9_331_000n);
      assert.equal(await balance(env.cUSD, liquidator), 6_001n * UNIT);
    });

    void it('liquidate: rejects a discount above MAX_DISCOUNT_BPS', async function () {
      const env = await flaggedBob();
      await viem.assertions.revertWithCustomError(
        env.market.write.liquidate([0n, liquidator.account.address, 1501], { account: auction.account }),
        env.market,
        'DiscountTooLarge',
      );
    });

    void it('unflag releases a position', async function () {
      const env = await setup();
      await depositBnb(env, bob, 10n);
      await borrow(env, bob, 4_000n);
      await env.oracle.write.setPrice([450n * USD]);
      await sweepAndFinalize(env, 0n);

      await env.market.write.unflag([0n], { account: auction.account });
      assert.equal(await isFlagged(env, 0n), false);
      await repay(env, bob, 4_000n);
    });
  });
});
