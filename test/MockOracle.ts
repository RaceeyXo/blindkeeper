import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

void describe('MockOracle', async function () {
  const { viem } = await network.create();
  const [owner, mallory] = await viem.getWalletClients();
  const BNB_600 = 600n * 10n ** 8n;

  void it('reports 8 decimals and the initial price', async function () {
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, BNB_600]);

    assert.equal(await oracle.read.decimals(), 8);
    assert.equal(await oracle.read.price(), BNB_600);
  });

  void it('lets the owner set the price', async function () {
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, BNB_600]);

    await oracle.write.setPrice([450n * 10n ** 8n]);

    assert.equal(await oracle.read.price(), 450n * 10n ** 8n);
  });

  void it('rejects setPrice from anyone but the owner', async function () {
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, BNB_600]);

    await viem.assertions.revertWithCustomErrorWithArgs(
      oracle.write.setPrice([1n], { account: mallory.account }),
      oracle,
      'OwnableUnauthorizedAccount',
      [mallory.account.address],
    );
  });

  void it('rejects a zero price', async function () {
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, BNB_600]);

    await viem.assertions.revertWithCustomError(oracle.write.setPrice([0n]), oracle, 'ZeroPrice');
  });
});
