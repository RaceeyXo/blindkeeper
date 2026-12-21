import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import type { PublicClient } from 'viem';

import { bucketize, scanBlindMarket, scanPublicLend, type PublicPosition } from '../bots/hunter/heatmap.ts';

const UNIT = 10n ** 6n;
const USD = 10n ** 8n;
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const C = '0x00000000000000000000000000000000000000c3';

void describe('hunter heatmap: bucketize', function () {
  const positions: PublicPosition[] = [
    { owner: A, collateral: 10n * UNIT, debt: 4_000n * UNIT, liquidationPrice: 500n * USD },
    { owner: B, collateral: 10n * UNIT, debt: 4_600n * UNIT, liquidationPrice: 575n * USD },
    { owner: C, collateral: 10n * UNIT, debt: 5_000n * UNIT, liquidationPrice: 625n * USD },
  ];

  void it('puts each position in the bucket where the price crosses its liquidation price', function () {
    const map = bucketize(positions, 600n * USD, 25n * USD, 5);
    // C is already liquidatable at $600 (needs $625).
    assert.deepEqual(map.liquidatableNow, { positions: 1, debtAtRisk: 5_000n * UNIT, hunterProfit: 400n * UNIT });
    // B turns liquidatable just below $575: bucket (550, 575].
    assert.equal(map.buckets[0].positions, 0);
    assert.equal(map.buckets[1].positions, 1);
    assert.equal(map.buckets[1].debtAtRisk, 4_600n * UNIT);
    assert.equal(map.buckets[1].hunterProfit, 368n * UNIT);
    // A turns liquidatable just below $500: bucket (475, 500].
    assert.equal(map.buckets[4].positions, 1);
    assert.equal(map.buckets[4].priceHigh, 500n * USD);
    assert.equal(map.buckets[4].priceLow, 475n * USD);
  });

  void it('drops debt-free positions and those below the last bucket', function () {
    const map = bucketize(
      [...positions, { owner: A, collateral: 1n, debt: 0n, liquidationPrice: 0n }],
      600n * USD,
      25n * USD,
      2,
    );
    const counted = map.liquidatableNow.positions + map.buckets.reduce((n, b) => n + b.positions, 0);
    assert.equal(counted, 2);
  });

  void it('rejects an empty grid', function () {
    assert.throws(() => bucketize(positions, 600n * USD, 0n, 4));
    assert.throws(() => bucketize(positions, 600n * USD, 1n, 0));
  });
});

void describe('hunter heatmap: what each market shows', async function () {
  const { fhevm, viem } = await network.create();
  const [owner, alice, bob] = await viem.getWalletClients();
  const client = (await viem.getPublicClient()) as unknown as PublicClient;

  void it('PublicLend: every amount and liquidation price', async function () {
    const bnb = await viem.deployContract('DemoERC20', ['Demo BNB', 'BNB']);
    const usd = await viem.deployContract('DemoERC20', ['Demo USD', 'USD']);
    const oracle = await viem.deployContract('MockOracle', [owner.account.address, 600n * USD]);
    const lend = await viem.deployContract('PublicLend', [bnb.address, usd.address, oracle.address, 8000]);
    await usd.write.mint([lend.address, 1_000_000n * UNIT]);
    for (const [user, debt] of [
      [alice, 4_000n],
      [bob, 4_600n],
    ] as const) {
      await bnb.write.mint([user.account.address, 10n * UNIT]);
      await bnb.write.approve([lend.address, 2n ** 255n], { account: user.account });
      await lend.write.deposit([10n * UNIT], { account: user.account });
      await lend.write.borrow([debt * UNIT], { account: user.account });
    }

    const scan = await scanPublicLend(client, lend.address, lend.abi);
    assert.equal(scan.price, 600n * USD);
    assert.deepEqual(
      scan.positions.map((p) => [p.owner.toLowerCase(), p.debt, p.liquidationPrice]),
      [
        [alice.account.address.toLowerCase(), 4_000n * UNIT, 500n * USD],
        [bob.account.address.toLowerCase(), 4_600n * UNIT, 575n * USD],
      ],
    );
    const map = bucketize(scan.positions, scan.price, 25n * USD, 4);
    assert.equal(map.buckets[1].debtAtRisk, 4_600n * UNIT);
  });

  void it('BlindKeeper: owners and flags only, no amounts', async function () {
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
    await cBNB.write.mint([alice.account.address, 10n * UNIT]);
    await cBNB.write.setOperator([market.address, Number(2n ** 48n - 1n)], { account: alice.account });
    const e = await fhevm.helpers.encryptUint64({
      value: 10n * UNIT,
      contractAddress: market.address,
      userAddress: alice.account.address,
    });
    await market.write.deposit([e.externalEuint64, e.inputProof], { account: alice.account });

    const view = await scanBlindMarket(client, market.address, market.abi);
    assert.equal(view.price, 600n * USD);
    assert.equal(view.buckets, null);
    assert.deepEqual(view.flagged, []);
    assert.equal(view.positions.length, 1);
    assert.equal(view.positions[0].owner.toLowerCase(), alice.account.address.toLowerCase());
    // The view carries no amount fields at all.
    assert.deepEqual(Object.keys(view.positions[0]).sort(), ['flagged', 'id', 'lastUpdateBlock', 'owner']);
  });
});
