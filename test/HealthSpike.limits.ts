import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/**
 * Probes the per-transaction FHE limits of a HealthSpike sweep in mock mode.
 *
 * The mock (cleartext) stack enforces the same HCULimit contract as the real host chain, with
 * maxHCUPerTx = 20,000,000 and maxHCUDepthPerTx = 5,000,000 (LibFhevmCleartextConfig). The test prints
 * gas, total HCU and HCU depth per batch size, and finds the largest batch a single sweep can cover.
 * Results are recorded in docs/DECISIONS.md.
 */
void describe('HealthSpike limits', async function () {
  const { fhevm, viem } = await network.create();
  const [owner] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  const MOCK_MAX_HCU_PER_TX = 20_000_000;
  const MOCK_MAX_HCU_DEPTH_PER_TX = 5_000_000;
  const PROBE_UP_TO = 16;
  const HCU_ERRORS: Record<string, string> = {
    '0x77e3c293': 'HCUTransactionLimitExceeded',
    '0xfc344870': 'HCUTransactionDepthLimitExceeded',
  };

  void it('finds the largest batch a single sweep can cover', async function () {
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * 10n ** 8n]);
    const spike = await viem.deployContract('HealthSpike', [oracle.address, 8000]);

    for (let i = 0; i < PROBE_UP_TO; i++) {
      // Alternate healthy / unhealthy so every select is exercised.
      const debt = i % 2 === 0 ? 1_000n : 5_000n;
      const input = await fhevm.client.encryptValues({
        values: [
          { type: 'uint64', value: 10n * 10n ** 6n },
          { type: 'uint64', value: debt * 10n ** 6n },
        ],
        contractAddress: spike.address,
        userAddress: owner.account.address,
      });
      await spike.write.openPosition([input.encryptedValues[0], input.encryptedValues[1], input.inputProof]);
    }

    const rows: string[] = [];
    let maxOk = 0;
    for (let n = 1; n <= PROBE_UP_TO; n++) {
      try {
        const hash = await spike.write.sweepRange([0n, BigInt(n)]);
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        const hcu = await fhevm.computeTransactionHCU(hash);
        assert.ok(hcu.globalHCU <= MOCK_MAX_HCU_PER_TX);
        assert.ok(hcu.maxHCUDepth <= MOCK_MAX_HCU_DEPTH_PER_TX);
        rows.push(
          `| ${String(n)} | ok | ${String(receipt.gasUsed)} | ${String(hcu.globalHCU)} | ${String(hcu.maxHCUDepth)} |`,
        );
        maxOk = n;
      } catch (e) {
        const selector = /HCU\w*Exceeded|0x[0-9a-f]{8}\b/.exec(String(e))?.[0];
        const reason = selector === undefined ? String(e).slice(0, 80) : (HCU_ERRORS[selector] ?? selector);
        rows.push(`| ${String(n)} | revert: ${reason} | | | |`);
        break;
      }
    }

    console.log(['', '| batch | result | gas | HCU total | HCU depth |', '|---|---|---|---|---|', ...rows].join('\n'));
    console.log(`\n      Largest batch per sweep (mock limits): ${String(maxOk)}\n`);
    assert.ok(maxOk >= 4, 'the hard-coded batch of 4 must fit');
  });
});
