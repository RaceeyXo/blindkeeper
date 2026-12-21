import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseEther } from 'viem';

import {
  type LiquidatorDeps,
  type Strategy,
  fixedStrategy,
  neverBid,
  parseStrategy,
  tick,
} from '../bots/liquidator/core.ts';

/** Two liquidator bots competing in sealed auctions, run against the mock chain. */
void describe('Liquidator bots', async function () {
  const { fhevm, viem, networkHelpers } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner, bob, botA, botB, botC] = wallets;
  type Wallet = (typeof wallets)[number];
  const publicClient = await viem.getPublicClient();

  const UNIT = 10n ** 6n;
  const USD = 10n ** 8n;
  const BIDDING = 60;

  void it('parses strategies', function () {
    assert.equal(parseStrategy('fixed:300')({ auctionId: 0n, positionId: 0n }), 300);
    const r = parseStrategy('random:200-900')({ auctionId: 0n, positionId: 0n });
    assert.ok(r !== null && r >= 200 && r <= 900);
    assert.equal(parseStrategy('never')({ auctionId: 0n, positionId: 0n }), null);
    assert.throws(() => parseStrategy('nope'));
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
    const auction = await viem.deployContract('SealedAuction', [
      owner.account.address,
      market.address,
      BigInt(BIDDING),
      60n,
      parseEther('0.01'),
    ]);
    await market.write.setBlindSweep([sweep.address]);
    await market.write.setAuction([auction.address]);
    await cUSD.write.mint([market.address, 1_000_000n * UNIT]);

    // bob: 10 BNB, $4,000 debt, flagged at $450
    await cBNB.write.mint([bob.account.address, 10n * UNIT]);
    await cBNB.write.setOperator([market.address, 2 ** 47], { account: bob.account });
    for (const [fn, v] of [
      ['deposit', 10n * UNIT],
      ['borrow', 4_000n * UNIT],
    ] as const) {
      const e = await fhevm.helpers.encryptUint64({
        value: v,
        contractAddress: market.address,
        userAddress: bob.account.address,
      });
      await market.write[fn]([e.externalEuint64, e.inputProof], { account: bob.account });
    }
    await oracle.write.setPrice([450n * USD]);
    await sweep.write.sweep([0n, 1n]);
    const [, , , , h] = await sweep.read.request([0n]);
    const d = await fhevm.helpers.decryptPublicUint8WithSignatures({ euint8: h });
    await sweep.write.finalize([0n, d.checkSignaturesArgs.abiEncodedCleartexts, d.checkSignaturesArgs.decryptionProof]);

    function bot(wallet: Wallet, strategy: Strategy): LiquidatorDeps {
      return {
        publicClient,
        walletClient: wallet,
        market: market.address,
        marketAbi: market.abi,
        auction: auction.address,
        auctionAbi: auction.abi,
        strategy,
        encryptDiscount: async (bps) => {
          const e = await fhevm.helpers.encryptUint16({
            value: bps,
            contractAddress: auction.address,
            userAddress: wallet.account.address,
          });
          return { handle: e.externalEuint16, inputProof: e.inputProof };
        },
        decryptReveal: async (minBid, winner) => {
          const r = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [minBid, winner] });
          return r.checkSignaturesArgs;
        },
      };
    }

    for (const w of [botA, botB, botC]) {
      await cUSD.write.mint([w.account.address, 10_000n * UNIT]);
      await cUSD.write.setOperator([market.address, 2 ** 47], { account: w.account });
    }

    async function cbnbOf(w: Wallet) {
      const handle = await cBNB.read.confidentialBalanceOf([w.account.address]);
      if (BigInt(handle) === 0n) return 0n; // never held any
      return fhevm.helpers.decryptUint64({
        euint64: handle,
        contractAddress: cBNB.address,
        userAddress: w.account.address,
      });
    }

    return { market, auction, bot, cbnbOf };
  }

  const actions = (xs: { action: string }[]) => xs.map((x) => x.action).filter((a) => a !== 'failed');

  void it('two bots compete; the lower discount wins and settles, the loser gets its bond back', async function () {
    const env = await setup();
    const a = env.bot(botA, fixedStrategy(300));
    const b = env.bot(botB, fixedStrategy(700));

    assert.deepEqual(actions(await tick(a)), ['open', 'bid']);
    assert.deepEqual(actions(await tick(b)), ['bid']); // auction already open
    assert.deepEqual(actions(await tick(a)), []); // already bid, bidding still open

    await networkHelpers.time.increase(BIDDING);
    assert.deepEqual(actions(await tick(b)), ['close']);
    assert.deepEqual(actions(await tick(b)), ['finalizeClose']);
    assert.deepEqual(actions(await tick(b)), ['withdrawBond']); // b lost
    assert.deepEqual(actions(await tick(a)), ['settle', 'withdrawBond']);
    assert.deepEqual(actions(await tick(a)), []);

    assert.equal(await env.cbnbOf(botA), 9_155_555n); // $4,000 * 1.03 / $450
    assert.equal(await env.cbnbOf(botB), 0n);
    assert.equal(await env.auction.read.bondOf([0n, botA.account.address]), 0n);
    assert.equal(await env.auction.read.bondOf([0n, botB.account.address]), 0n);
    const [, , , , flagged] = await env.market.read.positionInfo([0n]);
    assert.equal(flagged, false);
  });

  void it('with no bidders, a bot takes the 8% fallback', async function () {
    const env = await setup();
    const c = env.bot(botC, neverBid);

    assert.deepEqual(actions(await tick(c)), ['open']);
    await networkHelpers.time.increase(BIDDING);
    assert.deepEqual(actions(await tick(c)), ['close']);
    assert.deepEqual(actions(await tick(c)), ['settleFallback']);

    assert.equal(await env.cbnbOf(botC), 9_600_000n); // $4,000 * 1.08 / $450
  });
});
