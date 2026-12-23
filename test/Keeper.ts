import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

import { pages, runRound } from '../bots/keeper/core.ts';
import { viemKeeperDeps } from '../bots/lib/viem-keeper-deps.ts';

/**
 * Keeper core + viem adapter against the mock chain. Public decryption of pick uses the plugin's mock helper; on
 * BSC testnet, bots/keeper/main.ts plugs in @fhevm/sdk and the relayer instead.
 */
void describe('Keeper bot', async function () {
  const { fhevm, viem } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner, alice, bob, carol, keeper] = wallets;
  const publicClient = await viem.getPublicClient();
  type Wallet = (typeof wallets)[number];

  const UNIT = 10n ** 6n;
  const USD = 10n ** 8n;

  void it('pages() mirrors BlindSweep: the last page absorbs the remainder', function () {
    assert.deepEqual(pages(0n, 10), []);
    assert.deepEqual(pages(5n, 10), [[0n, 5n]]);
    assert.deepEqual(pages(19n, 10), [[0n, 19n]]);
    assert.deepEqual(pages(25n, 10), [
      [0n, 10n],
      [10n, 15n],
    ]);
  });

  async function setup() {
    const cBNB = await viem.deployContract('ConfidentialBNB');
    const cUSD = await viem.deployContract('ConfidentialUSD');
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * USD]);
    const market = await viem.deployContract('LendingMarket', [
      owner.account.address,
      cBNB.address,
      cUSD.address,
      oracle.address,
      8000,
    ]);
    const sweep = await viem.deployContract('BlindSweep', [market.address]);
    await market.write.setBlindSweep([sweep.address]);
    await cUSD.write.mint([market.address, 1_000_000n * UNIT]);

    async function openPosition(user: Wallet, bnb: bigint, usd: bigint) {
      await cBNB.write.mint([user.account.address, bnb * UNIT]);
      await cBNB.write.setOperator([market.address, 2 ** 47], { account: user.account });
      await cUSD.write.setOperator([market.address, 2 ** 47], { account: user.account });
      const d = await fhevm.helpers.encryptUint64({
        value: bnb * UNIT,
        contractAddress: market.address,
        userAddress: user.account.address,
      });
      await market.write.deposit([d.externalEuint64, d.inputProof], { account: user.account });
      const b = await fhevm.helpers.encryptUint64({
        value: usd * UNIT,
        contractAddress: market.address,
        userAddress: user.account.address,
      });
      await market.write.borrow([b.externalEuint64, b.inputProof], { account: user.account });
    }

    const deps = viemKeeperDeps({
      blindSweep: sweep.address,
      blindSweepAbi: sweep.abi,
      publicClient,
      walletClient: keeper,
      decryptPick: async (pickHandle) => {
        const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint8WithSignatures({
          euint8: pickHandle,
        });
        return {
          pick: clearValue,
          abiEncodedCleartexts: checkSignaturesArgs.abiEncodedCleartexts,
          decryptionProof: checkSignaturesArgs.decryptionProof,
        };
      },
    });
    return { oracle, market, openPosition, deps };
  }

  void it('a round over a healthy book flags nothing', async function () {
    const { openPosition, deps } = await setup();
    await openPosition(alice, 10n, 1_000n);
    await openPosition(bob, 10n, 2_000n);

    const [w] = await runRound(deps);

    assert.deepEqual(w.flagged, []);
    assert.equal(w.clear, true);
    assert.equal(w.sweeps, 1);
  });

  void it('flags every unhealthy position in one round, lowest index first', async function () {
    const { oracle, market, openPosition, deps } = await setup();
    await openPosition(alice, 10n, 4_000n); // unhealthy below $500
    await openPosition(bob, 10n, 1_000n); // unhealthy below $125
    await openPosition(carol, 10n, 4_500n); // unhealthy below $562.50
    await oracle.write.setPrice([450n * USD]);

    const [w] = await runRound(deps);

    assert.deepEqual(w.flagged, [0n, 2n]);
    assert.equal(w.clear, true);
    assert.equal(w.sweeps, 3);
    for (const [id, expected] of [
      [0n, true],
      [1n, false],
      [2n, true],
    ] as const) {
      const [, , , , flagged] = await market.read.positionInfo([id]);
      assert.equal(flagged, expected);
    }
  });

  void it('stops on a stale result and leaves the position for the next round', async function () {
    const { oracle, market, openPosition, deps } = await setup();
    await openPosition(alice, 10n, 4_000n);
    await oracle.write.setPrice([450n * USD]);

    // Alice touches her position (a zero deposit) between the sweep and the finalize.
    const racing = {
      ...deps,
      decryptPick: async (handle: `0x${string}`) => {
        const d = await deps.decryptPick(handle);
        const e = await fhevm.helpers.encryptUint64({
          value: 0n,
          contractAddress: market.address,
          userAddress: alice.account.address,
        });
        await market.write.deposit([e.externalEuint64, e.inputProof], { account: alice.account });
        return d;
      },
    };

    const [stale] = await runRound(racing);
    assert.equal(stale.clear, false);
    assert.deepEqual(stale.flagged, []);

    // The next round, without the race, flags her.
    const [next] = await runRound(deps);
    assert.deepEqual(next.flagged, [0n]);
    assert.equal(next.clear, true);
  });
});
