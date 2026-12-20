import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/**
 * BlindSweep at MAX_BATCH (20) against the per-transaction HCU caps, which on BSC testnet equal the mock's:
 * 20,000,000 total and 5,000,000 depth (docs/DECISIONS.md, D-007).
 */
void describe('BlindSweep limits', async function () {
  const { fhevm, viem } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner] = wallets;
  const publicClient = await viem.getPublicClient();

  const MAX_HCU_PER_TX = 20_000_000;
  const MAX_HCU_DEPTH_PER_TX = 5_000_000;

  void it('a full window of MAX_BATCH positions fits, one more position would not', async function () {
    const cBNB = await viem.deployContract('ConfidentialBNB');
    const cUSD = await viem.deployContract('ConfidentialUSD');
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * 10n ** 8n]);
    const market = await viem.deployContract('LendingMarket', [
      owner.account.address,
      cBNB.address,
      cUSD.address,
      oracle.address,
      8000,
    ]);
    const sweep = await viem.deployContract('BlindSweep', [market.address]);
    await market.write.setBlindSweep([sweep.address]);
    const maxBatch = await sweep.read.MAX_BATCH();
    assert.ok(wallets.length >= maxBatch, `need ${String(maxBatch)} accounts`);

    for (const user of wallets.slice(0, maxBatch)) {
      await cBNB.write.mint([user.account.address, 10n ** 6n]);
      await cBNB.write.setOperator([market.address, 2 ** 47], { account: user.account });
      const e = await fhevm.helpers.encryptUint64({
        value: 10n ** 6n,
        contractAddress: market.address,
        userAddress: user.account.address,
      });
      await market.write.deposit([e.externalEuint64, e.inputProof], { account: user.account });
    }

    const one = await sweep.write.sweep([0n, 1n]);
    const full = await sweep.write.sweep([0n, BigInt(maxBatch)]);
    const hcuOne = await fhevm.computeTransactionHCU(one);
    const hcuFull = await fhevm.computeTransactionHCU(full);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: full });
    const perPosition = (hcuFull.globalHCU - hcuOne.globalHCU) / (maxBatch - 1);

    console.log(
      `      sweep(${String(maxBatch)}): gas=${String(receipt.gasUsed)} HCU total=${String(hcuFull.globalHCU)} ` +
        `depth=${String(hcuFull.maxHCUDepth)}; per position ${String(perPosition)} HCU`,
    );
    assert.ok(hcuFull.globalHCU <= MAX_HCU_PER_TX);
    assert.ok(hcuFull.maxHCUDepth <= MAX_HCU_DEPTH_PER_TX);
    assert.ok(hcuFull.globalHCU + perPosition > MAX_HCU_PER_TX, 'MAX_BATCH could be raised');
  });
});
