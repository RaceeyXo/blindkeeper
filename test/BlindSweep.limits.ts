import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/**
 * BlindSweep's largest page (19 positions) against the per-transaction HCU caps, which on BSC testnet equal the mock's:
 * 20,000,000 total and 5,000,000 depth (docs/DECISIONS.md, D-007).
 */
void describe('BlindSweep limits', async function () {
  const { fhevm, viem } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner] = wallets;
  const publicClient = await viem.getPublicClient();

  const MAX_HCU_PER_TX = 20_000_000;
  const MAX_HCU_DEPTH_PER_TX = 5_000_000;

  void it('the largest page fits the per-transaction caps', async function () {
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
    const largest = 2 * (await sweep.read.PAGE_SIZE()) - 1;
    assert.ok(largest <= (await sweep.read.MAX_BATCH()));
    let one: `0x${string}` | undefined;
    assert.ok(wallets.length >= largest, `need ${String(largest)} accounts`);

    for (const user of wallets.slice(0, largest)) {
      await cBNB.write.mint([user.account.address, 10n ** 6n]);
      await cBNB.write.setOperator([market.address, 2 ** 47], { account: user.account });
      const e = await fhevm.helpers.encryptUint64({
        value: 10n ** 6n,
        contractAddress: market.address,
        userAddress: user.account.address,
      });
      await market.write.deposit([e.externalEuint64, e.inputProof], { account: user.account });
      one ??= await sweep.write.sweep([0n]); // a one-position book
    }

    assert.ok(one);
    // The page's open request must be finalized before the next sweep (D-023).
    const [, , , , handle] = await sweep.read.request([0n]);
    const d = await fhevm.helpers.decryptPublicUint8WithSignatures({ euint8: handle });
    await sweep.write.finalize([0n, d.checkSignaturesArgs.abiEncodedCleartexts, d.checkSignaturesArgs.decryptionProof]);
    const full = await sweep.write.sweep([0n]);
    const hcuOne = await fhevm.computeTransactionHCU(one);
    const hcuFull = await fhevm.computeTransactionHCU(full);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: full });
    const perPosition = (hcuFull.globalHCU - hcuOne.globalHCU) / (largest - 1);

    console.log(
      `      sweep(${String(largest)}): gas=${String(receipt.gasUsed)} HCU total=${String(hcuFull.globalHCU)} ` +
        `depth=${String(hcuFull.maxHCUDepth)}; per position ${String(perPosition)} HCU (incl. random offset)`,
    );
    assert.ok(hcuFull.globalHCU <= MAX_HCU_PER_TX);
    assert.ok(hcuFull.maxHCUDepth <= MAX_HCU_DEPTH_PER_TX);
  });
});
