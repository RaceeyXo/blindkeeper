import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/** PublicLend: the transparent twin. Everything here is public on purpose. */
void describe('PublicLend', async function () {
  const { viem } = await network.create();
  const [owner, alice, hunter] = await viem.getWalletClients();
  const UNIT = 10n ** 6n;
  const USD = 10n ** 8n;

  async function setup() {
    const bnb = await viem.deployContract('DemoERC20', ['Demo BNB', 'BNB']);
    const usd = await viem.deployContract('DemoERC20', ['Demo USD', 'USD']);
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * USD]);
    const lend = await viem.deployContract('PublicLend', [bnb.address, usd.address, oracle.address, 8000]);
    await usd.write.mint([lend.address, 1_000_000n * UNIT]);
    await bnb.write.mint([alice.account.address, 10n * UNIT]);
    await bnb.write.approve([lend.address, 2n ** 255n], { account: alice.account });
    await usd.write.approve([lend.address, 2n ** 255n], { account: alice.account });
    await lend.write.deposit([10n * UNIT], { account: alice.account });
    await lend.write.borrow([4_000n * UNIT], { account: alice.account });
    return { bnb, usd, oracle, lend };
  }

  void it('exposes every position and its exact liquidation price', async function () {
    const { lend } = await setup();

    assert.equal(await lend.read.ownerCount(), 1n);
    const [collateral, debt] = await lend.read.positions([alice.account.address]);
    assert.equal(collateral, 10n * UNIT);
    assert.equal(debt, 4_000n * UNIT);
    assert.equal(await lend.read.liquidationPrice([alice.account.address]), 500n * USD); // $4,000 / (10 * 0.8)
    assert.equal(await lend.read.isHealthy([alice.account.address]), true);
  });

  void it('reverts an over-limit borrow (and so reveals the limit)', async function () {
    const { lend } = await setup();
    await viem.assertions.revertWithCustomError(
      lend.write.borrow([800n * UNIT + 1n], { account: alice.account }),
      lend,
      'Unhealthy',
    );
  });

  void it('anyone liquidates at 8% the moment the price crosses', async function () {
    const { bnb, usd, oracle, lend } = await setup();
    await usd.write.mint([hunter.account.address, 10_000n * UNIT]);
    await usd.write.approve([lend.address, 2n ** 255n], { account: hunter.account });

    await viem.assertions.revertWithCustomError(
      lend.write.liquidate([alice.account.address], { account: hunter.account }),
      lend,
      'Healthy',
    );
    await oracle.write.setPrice([499n * USD]);
    await lend.write.liquidate([alice.account.address], { account: hunter.account });

    // $4,000 * 1.08 / $499 = 8.657314 BNB
    assert.equal(await bnb.read.balanceOf([hunter.account.address]), 8_657_314n);
    const [collateral, debt] = await lend.read.positions([alice.account.address]);
    assert.equal(debt, 0n);
    assert.equal(collateral, 10n * UNIT - 8_657_314n);
  });

  void it('repay is capped; withdraw is health-checked', async function () {
    const { usd, bnb, lend } = await setup();
    await usd.write.mint([alice.account.address, 1_000n * UNIT]);
    await lend.write.repay([10_000n * UNIT], { account: alice.account });
    assert.equal(await usd.read.balanceOf([alice.account.address]), 1_000n * UNIT);

    await lend.write.borrow([2_400n * UNIT], { account: alice.account });
    await viem.assertions.revertWithCustomError(
      lend.write.withdraw([6n * UNIT], { account: alice.account }),
      lend,
      'Unhealthy',
    );
    await lend.write.withdraw([5n * UNIT], { account: alice.account });
    assert.equal(await bnb.read.balanceOf([alice.account.address]), 5n * UNIT);
  });
});
