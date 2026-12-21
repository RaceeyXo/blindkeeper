import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseEther } from 'viem';

/**
 * SealedAuction in mock mode.
 *
 * Decryption rule: the tests decrypt only the auction's minBid and winner (public decryption), the sweep's pick
 * (public), and users' own token balances (user decryption). Losing bids are never decrypted.
 */
void describe('SealedAuction', async function () {
  const { fhevm, viem, networkHelpers } = await network.create();
  const wallets = await viem.getWalletClients();
  const [owner, bob, l1, l2, l3] = wallets;
  type Wallet = (typeof wallets)[number];
  const publicClient = await viem.getPublicClient();

  const UNIT = 10n ** 6n;
  const USD = 10n ** 8n;
  const FOREVER = 2 ** 47;
  const BIDDING = 60n;
  const SETTLE = 60n;
  const BOND = parseEther('0.01');

  /** bob: 10 BNB, $4,000 debt, flagged at $450. Liquidators l1..l3 hold $10,000 cUSD each and approved the market. */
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
      BIDDING,
      SETTLE,
      BOND,
    ]);
    await market.write.setBlindSweep([sweep.address]);
    await market.write.setAuction([auction.address]);
    await cUSD.write.mint([market.address, 1_000_000n * UNIT]);

    const encFor = (contract: `0x${string}`, user: Wallet) => ({
      u64: (value: bigint) =>
        fhevm.helpers.encryptUint64({ value, contractAddress: contract, userAddress: user.account.address }),
      u16: (value: number) =>
        fhevm.helpers.encryptUint16({ value, contractAddress: contract, userAddress: user.account.address }),
    });

    // bob's position
    await cBNB.write.mint([bob.account.address, 10n * UNIT]);
    await cBNB.write.setOperator([market.address, FOREVER], { account: bob.account });
    let e = await encFor(market.address, bob).u64(10n * UNIT);
    await market.write.deposit([e.externalEuint64, e.inputProof], { account: bob.account });
    e = await encFor(market.address, bob).u64(4_000n * UNIT);
    await market.write.borrow([e.externalEuint64, e.inputProof], { account: bob.account });
    await oracle.write.setPrice([450n * USD]);

    // sweep + flag
    await sweep.write.sweep([0n, 1n]);
    const [, , , , pickHandle] = await sweep.read.request([0n]);
    const d = await fhevm.helpers.decryptPublicUint8WithSignatures({ euint8: pickHandle });
    await sweep.write.finalize([0n, d.checkSignaturesArgs.abiEncodedCleartexts, d.checkSignaturesArgs.decryptionProof]);

    for (const l of [l1, l2, l3]) {
      await cUSD.write.mint([l.account.address, 10_000n * UNIT]);
      await cUSD.write.setOperator([market.address, FOREVER], { account: l.account });
    }

    async function bid(user: Wallet, auctionId: bigint, discountBps: number) {
      const b = await encFor(auction.address, user).u16(discountBps);
      return auction.write.bid([auctionId, b.externalEuint16, b.inputProof], { account: user.account, value: BOND });
    }

    /** close -> public decryption of (minBid, winner) -> finalizeClose. */
    async function closeAndReveal(auctionId: bigint) {
      await networkHelpers.time.increase(Number(BIDDING));
      await auction.write.close([auctionId]);
      const info = await auction.read.auction([auctionId]);
      const r = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [info[7], info[8]] });
      await auction.write.finalizeClose([
        auctionId,
        r.checkSignaturesArgs.abiEncodedCleartexts,
        r.checkSignaturesArgs.decryptionProof,
      ]);
      const after = await auction.read.auction([auctionId]);
      return { winner: after[5], discount: after[6] };
    }

    async function balance(token: typeof cBNB | typeof cUSD, user: Wallet) {
      return fhevm.helpers.decryptUint64({
        euint64: await token.read.confidentialBalanceOf([user.account.address]),
        contractAddress: token.address,
        userAddress: user.account.address,
      });
    }

    return { cBNB, cUSD, oracle, market, sweep, auction, bid, closeAndReveal, balance };
  }

  const eqAddr = (a: string, b: string) => {
    assert.equal(a.toLowerCase(), b.toLowerCase());
  };

  void it('the lowest sealed bid wins; only minBid and winner are revealed', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 900);
    await env.bid(l2, 0n, 300);
    await env.bid(l3, 0n, 600);

    const { winner, discount } = await env.closeAndReveal(0n);

    eqAddr(winner, l2.account.address);
    assert.equal(discount, 300);
  });

  void it('the winner settles: repays the debt and receives debt * (1 + discount) in collateral', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 900);
    await env.bid(l2, 0n, 300);
    await env.closeAndReveal(0n);

    await env.auction.write.settle([0n], { account: l2.account });

    // $4,000 * 1.03 / $450 = 9.155555 BNB
    assert.equal(await env.balance(env.cBNB, l2), 9_155_555n);
    assert.equal(await env.balance(env.cUSD, l2), 6_000n * UNIT);
    const [, state] = await env.auction.read.auction([0n]);
    assert.equal(state, 5); // Settled
    const [, , , , flagged] = await env.market.read.positionInfo([0n]);
    assert.equal(flagged, false);
  });

  void it('ties go to the earliest bid', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 500);
    await env.bid(l2, 0n, 500);

    eqAddr((await env.closeAndReveal(0n)).winner, l1.account.address);
  });

  void it('clamps a bid above the maximum discount', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 5_000);

    assert.equal((await env.closeAndReveal(0n)).discount, 1500);
  });

  void it('with no bids, anyone liquidates at the fixed 8% fallback', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await networkHelpers.time.increase(Number(BIDDING));
    await env.auction.write.close([0n]);

    await env.auction.write.settleFallback([0n], { account: l3.account });

    // $4,000 * 1.08 / $450 = 9.6 BNB
    assert.equal(await env.balance(env.cBNB, l3), 9_600_000n);
  });

  void it('a winner who misses the settle window forfeits the bond; fallback liquidates', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 900);
    await env.bid(l2, 0n, 300);
    await env.closeAndReveal(0n);

    await viem.assertions.revertWithCustomError(
      env.auction.write.settleFallback([0n], { account: l3.account }),
      env.auction,
      'SettleWindowOpen',
    );
    await networkHelpers.time.increase(Number(SETTLE) + 1);
    await viem.assertions.revertWithCustomError(
      env.auction.write.settle([0n], { account: l2.account }),
      env.auction,
      'SettleWindowOver',
    );

    await env.auction.write.settleFallback([0n], { account: l3.account });

    assert.equal(await env.balance(env.cBNB, l3), 9_600_000n);
    assert.equal(await env.auction.read.forfeitedBonds(), BOND);
    await viem.assertions.revertWithCustomError(
      env.auction.write.withdrawBond([0n], { account: l2.account }),
      env.auction,
      'NoBond',
    );
    const before = await publicClient.getBalance({ address: bob.account.address });
    await env.auction.write.withdrawForfeited([bob.account.address]);
    assert.equal(await env.auction.read.forfeitedBonds(), 0n);
    assert.equal(await publicClient.getBalance({ address: bob.account.address }), before + BOND);
  });

  void it('bonds: losers withdraw once the winner is known, the winner only after settling', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 900);
    await env.bid(l2, 0n, 300);

    await viem.assertions.revertWithCustomError(
      env.auction.write.withdrawBond([0n], { account: l1.account }),
      env.auction,
      'BondLocked',
    );
    await env.closeAndReveal(0n);

    const before = await publicClient.getBalance({ address: l1.account.address });
    await env.auction.write.withdrawBond([0n], { account: l1.account });
    assert.ok((await publicClient.getBalance({ address: l1.account.address })) > before);

    await viem.assertions.revertWithCustomError(
      env.auction.write.withdrawBond([0n], { account: l2.account }),
      env.auction,
      'BondLocked',
    );
    await env.auction.write.settle([0n], { account: l2.account });
    await env.auction.write.withdrawBond([0n], { account: l2.account });
    assert.equal(await env.auction.read.bondOf([0n, l2.account.address]), 0n);
  });

  void it('guards: flagged only, one auction per position, bond, one bid each, timing, winner only', async function () {
    const env = await setup();
    await viem.assertions.revertWithCustomError(env.auction.write.open([1n]), env.market, 'UnknownPosition');
    await env.auction.write.open([0n]);
    await viem.assertions.revertWithCustomError(env.auction.write.open([0n]), env.auction, 'AuctionActive');

    const b = await fhevm.helpers.encryptUint16({
      value: 100,
      contractAddress: env.auction.address,
      userAddress: l1.account.address,
    });
    await viem.assertions.revertWithCustomError(
      env.auction.write.bid([0n, b.externalEuint16, b.inputProof], { account: l1.account, value: BOND - 1n }),
      env.auction,
      'WrongBond',
    );
    await env.auction.write.bid([0n, b.externalEuint16, b.inputProof], { account: l1.account, value: BOND });
    await viem.assertions.revertWithCustomError(
      env.auction.write.bid([0n, b.externalEuint16, b.inputProof], { account: l1.account, value: BOND }),
      env.auction,
      'AlreadyBid',
    );
    await viem.assertions.revertWithCustomError(env.auction.write.close([0n]), env.auction, 'BiddingNotOver');

    await env.closeAndReveal(0n);
    await viem.assertions.revertWithCustomError(
      env.auction.write.settle([0n], { account: l2.account }),
      env.auction,
      'NotWinner',
    );
  });

  void it('a healthy (unflagged) position cannot be auctioned', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    await env.bid(l1, 0n, 100);
    await env.closeAndReveal(0n);
    await env.auction.write.settle([0n], { account: l1.account });

    await viem.assertions.revertWithCustomError(env.auction.write.open([0n]), env.auction, 'NotFlagged');
  });

  void it('bid and settle stay far inside the per-transaction HCU caps', async function () {
    const env = await setup();
    await env.auction.write.open([0n]);
    const first = await fhevm.computeTransactionHCU(await env.bid(l1, 0n, 900));
    const second = await fhevm.computeTransactionHCU(await env.bid(l2, 0n, 300));
    await env.closeAndReveal(0n);
    const settle = await fhevm.computeTransactionHCU(await env.auction.write.settle([0n], { account: l2.account }));

    for (const [name, m] of [
      ['first bid', first],
      ['second bid', second],
      ['settle', settle],
    ] as const) {
      console.log(`      ${name}: ${String(m.globalHCU)} HCU, depth ${String(m.maxHCUDepth)}`);
      assert.ok(m.globalHCU < 20_000_000);
      assert.ok(m.maxHCUDepth < 5_000_000);
    }
  });
});
