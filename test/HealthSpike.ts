import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/**
 * HealthSpike in mock mode.
 *
 * Decryption rule: the only value these tests decrypt is the sweep's `pick`, through public decryption, exactly as the
 * keeper will. Position collateral and debt are never decrypted.
 *
 * Units: collateral C in cBNB units, debt D in cUSD units, both 6 decimals. Price has 8 decimals. LT = 80%.
 * Unhealthy <=> C * P * LT < D * 10_000 * 1e8.
 */
void describe('HealthSpike', async function () {
  const { fhevm, viem } = await network.create();
  const [owner, keeper] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  const UNIT = 10n ** 6n; // token decimals
  const USD = 10n ** 8n; // oracle decimals
  const LT_BPS = 8000;
  const U64_MAX = (1n << 64n) - 1n;

  async function deploy(contractName: 'HealthSpike' | 'HealthSpikeOverflowProbe', priceUsd = 600n) {
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, priceUsd * USD]);
    const spike = await viem.deployContract(contractName, [oracle.address, LT_BPS]);
    return { oracle, spike };
  }

  type Spike = Awaited<ReturnType<typeof deploy>>['spike'];

  async function open(spike: Spike, collateral: bigint, debt: bigint) {
    const input = await fhevm.client.encryptValues({
      values: [
        { type: 'uint64', value: collateral },
        { type: 'uint64', value: debt },
      ],
      contractAddress: spike.address,
      userAddress: owner.account.address,
    });
    await spike.write.openPosition([input.encryptedValues[0], input.encryptedValues[1], input.inputProof]);
  }

  async function openAll(spike: Spike, positions: readonly (readonly [bigint, bigint])[]) {
    for (const [c, d] of positions) await open(spike, c, d);
  }

  /** Runs `sweep()` and reads the pick through public decryption. */
  async function sweepAndPick(spike: Spike) {
    await spike.write.sweep({ account: keeper.account });
    return fhevm.helpers.decryptPublicUint8({ euint8: await spike.read.lastPick() });
  }

  // 10 BNB at $600, LT 80% => borrowing power $4,800.
  const HEALTHY: readonly [bigint, bigint] = [10n * UNIT, 1_000n * UNIT];
  const UNHEALTHY: readonly [bigint, bigint] = [10n * UNIT, 5_000n * UNIT];
  const EDGE_HEALTHY: readonly [bigint, bigint] = [10n * UNIT, 4_800n * UNIT]; // exactly at the threshold
  const EDGE_UNHEALTHY: readonly [bigint, bigint] = [10n * UNIT, 4_800n * UNIT + 1n]; // one unit over

  void describe('select-pick over a batch of 4', function () {
    void it('all healthy -> NONE', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, HEALTHY, EDGE_HEALTHY, [0n, 0n]]);

      assert.equal(await sweepAndPick(spike), await spike.read.NONE());
    });

    void it('one unhealthy -> that index', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, HEALTHY, UNHEALTHY, HEALTHY]);

      assert.equal(await sweepAndPick(spike), 2);
    });

    void it('one unit over the threshold is unhealthy', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [EDGE_HEALTHY, HEALTHY, HEALTHY, EDGE_UNHEALTHY]);

      assert.equal(await sweepAndPick(spike), 3);
    });

    void it('two unhealthy -> the lowest index', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, UNHEALTHY, HEALTHY, UNHEALTHY]);

      assert.equal(await sweepAndPick(spike), 1);
    });

    void it('zero collateral with debt is unhealthy', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, HEALTHY, HEALTHY, [0n, 1n]]);

      assert.equal(await sweepAndPick(spike), 3);
    });

    void it('reacts to the oracle price', async function () {
      const { oracle, spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, HEALTHY, HEALTHY, HEALTHY]);
      assert.equal(await sweepAndPick(spike), await spike.read.NONE());

      // At $100, 10 BNB supports only $800 of debt, so every $1,000 loan is unhealthy.
      await oracle.write.setPrice([100n * USD]);
      assert.equal(await sweepAndPick(spike), 0);
    });

    void it('sweepRange covers a window that does not start at 0', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [UNHEALTHY, HEALTHY, HEALTHY, UNHEALTHY, HEALTHY]);

      await spike.write.sweepRange([1n, 4n]);
      // Index is relative to `start`: position 3 is batch index 2.
      assert.equal(await fhevm.helpers.decryptPublicUint8({ euint8: await spike.read.lastPick() }), 2);
    });

    void it('rejects batches that are empty, too long or past the end', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, HEALTHY, HEALTHY]);

      await viem.assertions.revertWithCustomError(spike.write.sweep(), spike, 'BadBatch');
      await viem.assertions.revertWithCustomError(spike.write.sweepRange([0n, 0n]), spike, 'BadBatch');
      await viem.assertions.revertWithCustomError(spike.write.sweepRange([2n, 2n]), spike, 'BadBatch');
      await viem.assertions.revertWithCustomError(spike.write.sweepRange([0n, 256n]), spike, 'BadBatch');
    });
  });

  void describe('public decryption and on-chain verification', function () {
    void it('makes only pick publicly decryptable and verifies its KMS proof on chain', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, UNHEALTHY, HEALTHY, HEALTHY]);
      await spike.write.sweep();

      const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint8WithSignatures({
        euint8: await spike.read.lastPick(),
      });
      assert.equal(clearValue, 1);
      assert.equal(await spike.read.pickPending(), true);

      await spike.write.finalizeSweep([checkSignaturesArgs.abiEncodedCleartexts, checkSignaturesArgs.decryptionProof]);

      assert.equal(await spike.read.pickPending(), false);
      assert.equal(await spike.read.lastPickClear(), 1);
    });

    void it('rejects a forged cleartext', async function () {
      const { spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, UNHEALTHY, HEALTHY, HEALTHY]);
      await spike.write.sweep();
      const { checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint8WithSignatures({
        euint8: await spike.read.lastPick(),
      });
      const forged = `0x${0n.toString(16).padStart(64, '0')}` as const;

      await assert.rejects(spike.write.finalizeSweep([forged, checkSignaturesArgs.decryptionProof]));
      assert.equal(await spike.read.pickPending(), true);
    });

    void it('rejects finalize with no pending sweep', async function () {
      const { spike } = await deploy('HealthSpike');

      await viem.assertions.revertWithCustomError(spike.write.finalizeSweep(['0x', '0x']), spike, 'NoPendingSweep');
    });
  });

  void describe('overflow at the maximum position size (euint64 vs euint128)', function () {
    // Each case: [collateral, debt, truly unhealthy?]. Truth is computed with exact bigint arithmetic.
    const k = 600n * USD * BigInt(LT_BPS);
    const truth = (c: bigint, d: bigint) => c * k < d * 10_000n * USD;

    void it('euint128 is exact at C = D = 2^64 - 1', async function () {
      // Max position at $600: hugely overcollateralized.
      const { oracle, spike } = await deploy('HealthSpike');
      // Empty fillers stay healthy at any price.
      await openAll(spike, [
        [0n, 0n],
        [0n, 0n],
        [0n, 0n],
        [U64_MAX, U64_MAX],
      ]);
      assert.equal(truth(U64_MAX, U64_MAX), false);
      assert.equal(await sweepAndPick(spike), await spike.read.NONE());

      // Same max position at $1: 0.8 * C < D, unhealthy. Both products are at their largest here without wrapping.
      await oracle.write.setPrice([1n * USD]);
      assert.equal(await sweepAndPick(spike), 3);
    });

    void it('euint64 wraps and misclassifies ordinary positions', async function () {
      const cases: readonly (readonly [bigint, bigint])[] = [
        HEALTHY, // 10 BNB / $1,000: euint64 says unhealthy
        UNHEALTHY, // 10 BNB / $5,000: euint64 says healthy
        [1n << 47n, 1n], // C * k = 2^64 * odd: wraps to exactly 0
        [U64_MAX, U64_MAX],
      ];

      for (const [c, d] of cases) {
        const wide = await deploy('HealthSpike');
        const narrow = await deploy('HealthSpikeOverflowProbe');
        await openAll(wide.spike, [
          [0n, 0n],
          [0n, 0n],
          [0n, 0n],
          [c, d],
        ]);
        await openAll(narrow.spike, [
          [0n, 0n],
          [0n, 0n],
          [0n, 0n],
          [c, d],
        ]);

        const expected = truth(c, d) ? 3 : 255;
        assert.equal(await sweepAndPick(wide.spike), expected, `euint128 wrong for C=${String(c)} D=${String(d)}`);
        assert.notEqual(
          await sweepAndPick(narrow.spike),
          expected,
          `euint64 unexpectedly right for C=${String(c)} D=${String(d)}`,
        );
      }
    });

    void it('rejects a price whose P * LT would not fit in 64 bits', async function () {
      const { oracle, spike } = await deploy('HealthSpike');
      await openAll(spike, [HEALTHY, HEALTHY, HEALTHY, HEALTHY]);
      await oracle.write.setPrice([U64_MAX / BigInt(LT_BPS) + 1n]);

      await viem.assertions.revertWithCustomError(spike.write.sweep(), spike, 'PriceTooLarge');
    });
  });

  void it('reports gas and HCU for the batch-of-4 sweep', async function () {
    const { spike } = await deploy('HealthSpike');
    await openAll(spike, [HEALTHY, UNHEALTHY, HEALTHY, UNHEALTHY]);

    const hash = await spike.write.sweep();
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const hcu = await fhevm.computeTransactionHCU(hash);

    console.log(
      `      sweep(4): gas=${String(receipt.gasUsed)} HCU total=${String(hcu.globalHCU)} depth=${String(hcu.maxHCUDepth)} ` +
        `(mock caps: 20,000,000 total / 5,000,000 depth)`,
    );
    assert.equal(receipt.status, 'success');
  });
});
