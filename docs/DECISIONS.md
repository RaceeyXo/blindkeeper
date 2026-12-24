# Decisions

Each entry: what we chose, why, and the evidence. Newest last. "Prompt" means the Phase 1 kickoff prompt.

## D-001: Toolchain follows the current official template (Hardhat 3 + viem + `@fhevm/sdk`)

- `zama-ai/fhevm-hardhat-template` (imported at commit `6243e61`, 2026-12-16) is now **Hardhat 3, viem and
  `node:test`**, with `@fhevm/hardhat-plugin-v3` 0.14.1 and **`@fhevm/sdk` 0.14.9**.
- The prompt asks for ethers v6 and "the Zama relayer SDK". `@fhevm/sdk` is the relayer SDK's successor (its README
  still calls itself the Relayer SDK) and ships both a viem adapter (`@fhevm/sdk/viem`) and an ethers adapter
  (`@fhevm/sdk/ethers`).
- Choice: viem everywhere (tests, scripts, keeper and liquidator bots), confirmed by the owner on 2026-12-19.

## D-002: Health products are computed in `euint128`

Formula (both tokens 6 decimals, price 8 decimals, LT in bps):

```
unhealthy  <=>  C * P * LT  <  D * 10_000 * 1e8
```

The prompt writes `C * P * LT < D * 10_000`; the extra `1e8` (`PRICE_SCALE`) normalizes the 8-decimal price so that
C and D, which share a decimal count, compare correctly.

**Evidence** (`test/HealthSpike.ts`, "overflow at the maximum position size"). With P = $600 and LT = 80%,
`k = P * LT = 4.8e14`:

| Side       | Wraps `uint64` from  | Meaning                 |
| ---------- | -------------------- | ----------------------- |
| `C * k`    | C ≥ 38,431 units     | 0.038 BNB of collateral |
| `D * 1e12` | D ≥ 18,446,745 units | $18.45 of debt          |

`euint64` therefore wraps on ordinary positions, and the test shows it gives the wrong answer both ways:

| Position (at $600)  | Truth     | `euint64` (probe) | `euint128` |
| ------------------- | --------- | ----------------- | ---------- |
| 10 BNB / $1,000     | healthy   | **unhealthy**     | healthy    |
| 10 BNB / $5,000     | unhealthy | **healthy**       | unhealthy  |
| 2^47 units / 1 unit | healthy   | **unhealthy**     | healthy    |
| C = D = 2^64 − 1    | healthy   | **unhealthy**     | healthy    |

`euint128` is exact for every possible position: `C < 2^64` and `k ≤ 2^64` (enforced: the sweep reverts with
`PriceTooLarge` otherwise) give `C * k < 2^128`; `D * 1e12 < 2^104`. The max-size test also checks the unhealthy
direction (C = D = 2^64 − 1 at $1 → picked).

Cost: two `mul(euint128, scalar)` at 696k HCU each make up 84% of the per-position cost (D-007).

## D-003: Network config contract is `ZamaBscConfig`

`@fhevm/solidity` 0.14.9 `config/ZamaConfig.sol` provides `ZamaBscConfig` (chain 56, chain 97, and 31337 for local
tests). `ZamaEthereumConfig` reverts on chain 97. `ZamaMultiChainConfig` also works but is broader than we need.
BSC testnet addresses: ACL `0x9Adac873…ac36`, executor `0x24f6bBCd…Ece08`, KMSVerifier `0x1F7CAD0c…cdcB`.

## D-004: Public decryption API (0.14.9), confirmed against the installed packages

| Step          | API                                                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On chain      | `FHE.makePubliclyDecryptable(handle)` (same as prompt)                                                                                                                                       |
| Off chain     | `fhevmClient.decryptPublicValuesWithSignatures({ encryptedValues: [handle] })`, which returns `clearValues` and `checkSignaturesArgs { handlesList, abiEncodedCleartexts, decryptionProof }` |
| Back on chain | `FHE.checkSignatures(bytes32[] handlesList, bytes abiEncodedCleartexts, bytes decryptionProof)` (same name as prompt; reverts `InvalidKMSSignatures`, emits `PublicDecryptionVerified`)      |
| Mock helpers  | `fhevm.helpers.decryptPublicUint8(...)` / `decryptPublicUint8WithSignatures(...)`                                                                                                            |

Differences from what the prompt implies:

- Relayer for BSC testnet: `https://relayer.testnet.zama.org`, from `@fhevm/sdk/chains` `bscTestnet`.
- On a non-Ethereum host (BSC), `@fhevm/sdk` refuses to encrypt unless it can verify the FHE public key against the
  `KMSGeneration` contract on Ethereum: the client needs `options.keyVerification = { chain: sepolia, client }`. So
  the BSC spike also needs a read-only **`SEPOLIA_RPC_URL`**.
- Hosted relayers may need an API key (`x-api-key`); the script sends `ZAMA_RELAYER_API_KEY` if it is set.
- `FHE.toBytes32(handle)` builds the `handlesList` on chain.

## D-005: ERC-7984 "success flag" is the returned `euint64 transferred`

OpenZeppelin `ERC7984.confidentialTransfer*` returns `euint64 transferred` (zero when the balance is too low), not an
`ebool`. Gating rule for Phases 2–3: derive `ebool ok = FHE.eq(transferred, requested)` (or use `transferred` as the
amount actually moved) and gate every release of value on it. A test checks that an over-balance transfer moves zero
and does not revert.

## D-006: `pick` encoding

`euint8`, `NONE = 255`. The batch is capped at 255 (`MAX_BATCH`) so an index can never equal NONE. `sweepRange(start,
count)` returns an index relative to `start`. The select chain runs from the last index to the first, so the lowest
unhealthy index wins. The starting `FHE.asEuint8(NONE)` and the per-index `FHE.asEuint8(j)` are trivial encryptions
of public constants and leak nothing.

## D-007: Per-transaction FHE limits and maximum batch size

Measured in mock mode (`test/HealthSpike.limits.ts`). The mock runs Zama's `HCULimit` contract with the
same per-op costs as the host chain, and caps of **20,000,000 HCU per tx** and **5,000,000 HCU depth per tx**
(`LibFhevmCleartextConfig`).

| Batch |                                                                Gas |  HCU total | HCU depth |
| ----: | -----------------------------------------------------------------: | ---------: | --------: |
|     1 |                                                            667,020 |  1,662,128 |   966,032 |
|     4 |                                                          2,052,976 |  6,648,416 | 1,131,032 |
|     8 |                                                          3,914,192 | 13,296,800 | 1,351,032 |
|    12 |                                                          5,775,411 | 19,945,184 | 1,571,032 |
|    13 | reverts with `HCUTransactionLimitExceeded` (selector `0x77e3c293`) |            |           |

- Per position: **1,662,096 HCU** = 2 × `mul(euint128, scalar)` (696,000) + `lt(euint128)` (215,000) +
  `select(euint8)` (55,000). Casts and trivial encryptions are negligible.
- Depth grows only 55,000 per position (the select chain), so **total HCU, not depth, is the binding limit**.
- **Largest batch per sweep: 12** under the mock caps. Gas (~470k per position) is far from BSC's block gas limit.
- Op costs on the live chain (from `HCULimit.sol` 0.5.0): mul128 scalar 696k, lt128 215k, select 55–57k, mul64
  scalar 365k, lt64 146k.
- **BSC testnet caps, read live on 2026-12-19** (block 149,464,459): `HCULimit` v0.5.0 at
  `0x7bDfa66E82659de3e47C6bc69E97B82f7142441E` reports `maxHCUPerTx = 20,000,000`, `maxHCUDepthPerTx = 5,000,000`,
  `globalHCUCapPerBlock = 281,474,976,710,655` (uint48 max, so no effective per-block cap). These equal the mock
  caps, so **the largest batch per sweep on BSC testnet is 12**. `scripts/spike-bsc.ts` re-reads them on every run
  (`executor.getHCULimitAddress()`) and can confirm with `SPIKE_PROBE_UP_TO=n` (estimateGas only).
- The per-block cap is a protocol setting and could be lowered later; the script prints it.

Options for Phase 2 if 12 is too small (not built yet):

1. Have LendingMarket keep `D * 1e12` as a `euint128` that it updates on borrow and repay. This drops one 128-bit mul
   per position: ~966k HCU, so ~20 positions per tx.
2. Split a large book into several sweep transactions (several sweeps in parallel, each over its own window).

## D-008: OpenZeppelin confidential contracts peer pin

`@openzeppelin/confidential-contracts` 0.5.3 declares peer `@fhevm/solidity` **0.11.1**, while the template uses
0.14.9. We override the peer to 0.14.9 in `package.json` `overrides`. Everything compiles and the token tests pass
(mint, encrypted mint, zero-move on insufficient balance). Watch for an OZ release that targets 0.14.

## D-009: `CLAUDE.md` and `docs/ARCHITECTURE.md` were drafted from the prompt

The repo had neither when Phase 1 began. Both were drafted from the kickoff prompt and marked as drafts for owner
review.

## D-010: LendingMarket keeps `debtScaled`; BlindSweep `MAX_BATCH = 20`

LendingMarket stores `debtScaled = D * 1e12` as a `euint128` and updates it on every debt change (borrow, repay,
seize). The borrower pays that one 128-bit multiplication when the debt changes. BlindSweep then needs only
`mul(C, P·LT) + lt + select` per position.

Measured (`test/BlindSweep.limits.ts`): **966,064 HCU per position**. A 20-position sweep uses 19,321,312 HCU, 6.79M
gas and 2,011,032 depth. A 21st position would exceed the 20,000,000 per-tx cap, so `MAX_BATCH = 20` (up from 12 in
the spike).

## D-011: Market behaviour that keeps health private

- **Silent failure.** A borrow or withdraw that would leave the position unhealthy, exceed the balance, or exceed
  the market's liquidity moves **zero** and does not revert, because a revert would reveal health. Users learn the
  outcome from their own balance (user decryption).
- **Gate on the transfer result.** Every state change uses the `euint64` the token reports as actually
  transferred (D-005). Tests cover a deposit larger than the balance and a borrow larger than the liquidity: neither
  changes the position.
- **Repay is capped** at the outstanding debt with `FHE.min` before the transfer, so overpaying takes nothing extra.
- **Events say that, never how much.** `PositionUpdated(id, action)` names the operation. The function selector of
  the transaction already reveals that, so the event leaks nothing new.

## D-012: Sweep results go stale; flagged positions are frozen and skipped

- A sweep judges positions at its block. `finalize` happens later, after the relayer decrypts. The market ignores a
  flag (`flag` returns false) when the position changed at or after the sweep block (`lastUpdateBlock >=
sweepBlock`). Same-block changes count as stale too, because their order within the block is unknown. The keeper
  re-sweeps next round.
- A flagged position is **frozen**: deposit, withdraw, borrow and repay revert with `PositionIsFlagged`, so its owner
  cannot change it while it waits for liquidation. Being flagged is public anyway: it is the "this position is being
  liquidated" fact that BlindKeeper accepts leaking.
- BlindSweep **skips flagged positions**. Otherwise a flagged position, still unhealthy until seized, would win the
  lowest-index pick forever and hide every other unhealthy position in its window. The keeper re-sweeps a window
  after each flag until the pick is NONE.
- The auction resolves a flag with `liquidate` (D-014). The Phase 2 placeholder `seize` was replaced in Phase 3.

## D-013: The Phase 1 live BSC run is still pending

The owner chose to start Phase 2 before the live run. A throwaway testnet wallet was generated in the session
sandbox but not funded. It is lost when the sandbox is reclaimed, so a new one must be generated (or the owner's
own key used) when the run happens. Live HCU caps were read on chain and match the mock (D-007).

## D-014: `seize` became `liquidate(id, liquidator, discountBps)`

Phase 2's `seize` moved all collateral to the winner. That overpays the liquidator and cannot be gated on repayment.
`liquidate` (auction only, flagged positions only) does it in one transaction, without decrypting anything:

1. Pull the full encrypted debt `D` in cUSD from the liquidator (`confidentialTransferFrom`; the liquidator must have
   made the market a cUSD operator).
2. `paid = FHE.eq(received, D)`. ERC-7984 moves all or nothing, so this is the success flag (D-005).
3. Collateral owed `x = min(C, D·(BPS+discount)·1e8 / (P·BPS))`, in euint128 (`D·(BPS+disc)·1e8 < 2^105`).
4. Send `select(paid, x, 0)`, subtract what was actually sent from `C`, and clear the debt only if `paid`.

Leftover collateral stays with the owner. The position is unflagged either way; if payment failed it is still
unhealthy and the next sweep flags it again. `MAX_DISCOUNT_BPS = 1500`. Measured: settle (which calls `liquidate`)
uses 3,831,288 HCU, depth 2,634,064.

## D-015: Sealed auction design

- **Bids:** `euint16` discount in bps, one per address, clamped with `FHE.min` to `MAX_DISCOUNT_BPS`. The running
  minimum uses strict `FHE.lt`, so ties go to the earliest bid. The winner is an `eaddress` updated with the same
  `select`. Measured: 88,032 HCU for the first bid, 310,032 for later ones.
- **Reveal:** `close` makes only `minBid` and `winner` publicly decryptable; `finalizeClose` checks the KMS proof
  with `FHE.checkSignatures`. Losing bids are never decrypted, by anyone.
- **Bonds are public ETH (tBNB)**, a fixed amount per bid, so the set of bidders is public; their bids are not.
  Losers withdraw once the winner is known; the winner only after settling.
- **Settle window:** only the winner may settle, within `settleWindow`. After it, anyone may `settleFallback` at 8%
  and the winner's bond is forfeited to `forfeitedBonds`, which the owner withdraws.
- **No bids:** `close` goes straight to the fallback state; anyone may liquidate at the fixed 8%.
- **Known limitation:** a winner who settles without enough cUSD (or without the operator approval) moves nothing
  and still gets the bond back, because the auction cannot see that the payment failed without decrypting it. The
  position is re-flagged by the next sweep and re-auctioned. The cost to the griefer is gas and one auction round.
  A fix (e.g. escrowing the debt in cUSD at bid time) is out of scope for the hackathon.
- **Known limitation:** a flagged position stays frozen until liquidated, even if the price recovers. The owner
  cannot repay out of it. `unflag` exists in the market for a future auction rule, but the current auction never
  calls it.

## D-016: PublicLend, the plaintext twin

`contracts/public/PublicLend.sol` mirrors the market with plain ERC-20s (`DemoERC20`, 6 decimals) and the same
oracle and LT. Over-limit borrows revert, anyone can `liquidate(owner)` at a fixed 8% the moment the price crosses,
and `liquidationPrice(owner)` returns the exact trigger. It exists only so the demo can show what a transparent
market leaks. It shares the oracle with LendingMarket in `deploy:bsc`, so one `setPrice` moves both.

## D-017: The hunter heatmap

`bots/hunter/heatmap.ts` (`npm run heatmap`) reads everything a liquidation hunter can read:

- PublicLend: each position's collateral, debt and liquidation price, bucketed by price below the current one, with
  the debt that turns liquidatable in each bucket and the hunter's 8% profit there.
- BlindKeeper: owners, `lastUpdateBlock` and flags only. There is no price map to draw; the only signal is a flag,
  which appears when the position is already being liquidated.

The BlindKeeper scan decrypts nothing. Its test asserts that the view carries no amount fields.

## D-018: Liquidator bots

`bots/liquidator` runs one idempotent state machine per tick: open auctions for flagged positions, bid by strategy
(`fixed:<bps>`, `random:<lo>-<hi>`, `never`), close, reveal, settle and withdraw bonds, or settle the fallback. Each
action is simulated first and logged as failed rather than crashing on revert, so two bots can race safely. Two
instances with different keys and strategies (`LIQUIDATOR_KEY_VAR`, `LIQUIDATOR_STRATEGY`) make the demo's competing
liquidators.

## D-019: The demo page replays a recorded mock run, and reads testnet live when deployed

- **Replay** (`web/public/scenario.json`, `npm run record:demo`): one crash ($600 → $460) on the FHEVM mock, with the
  real contracts, keeper and liquidator bots. Each frame holds what an observer could read on chain: PublicLend
  amounts and liquidation prices, BlindKeeper owners, ciphertext handles, flags and events. The recorder decrypts
  only what the bots decrypt (`pick`, `minBid`, `winner`) plus the liquidators' own cBNB balances. The page works
  with no deployment and no funds.
- **Live** (`web/public/deployment.json`, written by `deploy:bsc`): the browser reads public state and logs over RPC
  every 6 seconds. It decrypts nothing and holds no keys.
- The replay's "liquidator's cut, BlindKeeper" tile multiplies the winning discount by **PublicLend's** debts for
  the same borrowers. Those are public by construction in the twin; no BlindKeeper amount is decrypted. In Live mode
  that tile shows only the winning discount.
- Static export (`output: 'export'`), so the page can be hosted anywhere. Live mode reuses
  `bots/hunter/heatmap.ts` (Turbopack root set to the repo).

## D-020: Testnet demo helpers

`seed:bsc` opens the six demo borrowers in both markets. Their keys are derived from `PRIVATE_KEY`
(`keccak256(key ‖ "blindkeeper-borrower-i")`), so reruns are idempotent and no new secrets are needed. The deployer
funds each with 0.01 tBNB for gas. `price:bsc -- <usd>` moves the shared oracle. `verify:bsc` verifies every contract
using the constructor inputs that `deploy:bsc` now records.

## D-021: Sweeps cover fixed pages (supersedes the free window in D-010)

`sweep(start, count)` let any caller sweep one position and read whether that borrower is healthy, or subtract two
overlapping windows to get the same answer. `sweep(page)` covers a fixed page of `PAGE_SIZE = 10`. The last page
absorbs the remainder (10 to 19 positions), so no page is smaller than 10 once the book has 10 positions, and it still
fits `MAX_BATCH = 20`. Measured at 19 positions: 18,355,248 HCU, depth 1,956,032.

What remains: a pick implies that lower unflagged positions in the page are healthy at that price, and `NONE` implies
all of them are. A keeper must learn this to stop sweeping.

## D-022: Health is re-checked at settlement; a flagged owner can cure (supersedes the freeze in D-012 and D-015)

The flag is public and can be out of date by the time the auction ends. `liquidate` now evaluates health again under
encryption at the current price and multiplies it into the payment gate, so a position that is healthy again loses
nothing and is released. `deposit` and `repay` stay open while flagged; `borrow` and `withdraw` do not. A token
repayment cannot block liquidation, because the re-check looks at health, not at whether the position changed.

`PositionLiquidated` therefore means the auction was executed, not that value moved. Settle now costs 4,817,354 HCU
(was 3,831,288); depth is unchanged at 2,634,064.

## D-023: Random-offset pick, one open request per page, no stale-result check (amends D-021, D-022)

Review of D-021 and D-022 found two problems, both reproduced in mock mode.

1. **Reading one borrower.** `sweep` makes `pick` decryptable before `finalize`, and `pick` was the lowest unhealthy
   index. Anyone could sweep, decrypt and never finalize. A pick of 0 meant "position 0 is unhealthy" with no flag;
   any other result meant it was healthy. A pick of `j` proved positions `0..j-1` healthy.
2. **Blocking a page.** `flag` ignored results for positions changed at or after the sweep block. An unhealthy
   borrower could make an encrypted zero deposit between `sweep` and `finalize` every round. Their pick was always
   stale, and the keeper never reached the unhealthy positions above them in the page.

Changes:

- **Random offset.** `sweep` computes `after_j`, the lowest unhealthy unflagged index at or after `j`, for every `j`
  (the same select chain as before, keeping the intermediate values). Four `FHE.randEbool` bits pick `after_r` through
  a 16-leaf select tree; leaf `i` holds `after_{i mod count}`. If that is `NONE`, the pick wraps around to `after_0`.
  A pick no longer implies anything certain about lower positions. The offset is not uniform when 16 is not a multiple
  of the page size (for 10, offsets 0 to 5 are twice as likely as 6 to 9). That is the price of a fixed, small HCU
  cost: about 1,000,000 HCU per sweep. The largest page (19) now measures 19,366,248 HCU, depth 2,286,032, against
  the 20,000,000 cap.
- **One open request per page, no expiry.** `sweep` reverts `PageBusy` while the page's last request is unfinalized.
  `finalize` stays open to anyone, and the keeper finalizes any open request before it sweeps. So a decrypted pick
  cannot be read and dropped: it becomes a public flag. A cooldown and an expiry window were considered and left
  out: the cooldown only delays liquidation, and an expiry would let someone read a pick and wait for it to lapse.
- **No stale-result check in `flag`.** D-022 made the flag safe to be wrong: `liquidate` re-checks health and moves
  nothing for a healthy position. So `flag` now flags even if the position changed after the sweep. A borrower who
  cured in between is flagged anyway and spared at settlement. Until then they cannot borrow or withdraw.

Not changed: `PositionLiquidated` is still emitted when settlement moves nothing (D-022). The demo's Live mode and the
recorder label it as a liquidation; that is tracked separately.

## D-024: Zama's cUSDCMock is the debt token on BSC testnet

On testnet the market lends Zama's official confidential test token instead of our own `cUSD`, so judges see a token
they recognise and the demo does not depend on a faucet we wrote.

Checked on 2026-12-24, against Zama's sources and on chain (chain 97):

- **cUSDCMock** `0xbD875FBC6048461f703691793049Da082CeF9e78`. Listed in `zama-ai/protocol-registry` `testnet.md` as
  `BNB_CONFIDENTIAL_USDC_MOCK`. An upgradeable proxy owned by `0xE3c1b892…8d17` (the registry's BNB testnet DAO);
  implementation `0xc2200ccd…6795` exposes `wrap`, `unwrap`, `finalizeUnwrap`, `rate`, `underlying`, `setOperator`,
  `confidentialTransferFrom` and `pause`, and no `mint`. "Confidential USDC (Mock)", 6 decimals, `rate()` 1,
  `underlying()` USDCMock, not paused.
- **USDCMock** `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`. Not in the registry's BSC section (it lists no BSC
  ERC-20s); listed in Zama's BNB Chain launch post and confirmed as the wrapper's `underlying()`. "USD Coin (Mock)",
  6 decimals, open `mint(address, uint256)`: an `eth_call` accepts 1,000,000 USDC and reverts at 1,000,000.000001.

How it is used:

- `deploy:bsc` (default `DEBT_TOKEN=zama`) runs `checkDebtToken` before deploying anything, passes cUSDCMock to
  `LendingMarket` as `debtToken`, and funds the market with `mint` → `approve` → `wrap(market, 1,000,000)`.
  No contract changed: the market only needs ERC-7984 `confidentialTransfer` / `confidentialTransferFrom`.
- The public twin lends USDCMock directly, so both markets lend the same dollar; only the visibility differs.
- Liquidator bots mint 100,000 USDCMock, wrap it, and make the market their operator.
- `verify:bsc` skips both tokens: they are Zama's and already deployed.
- Local tests keep `ConfidentialUSD`. `contracts/mocks/MockUSDC.sol` and `MockConfidentialUSDC.sol` (OpenZeppelin's
  `ERC7984ERC20Wrapper`, plus a pause switch) stand in for Zama's tokens in `test/ZamaDebtToken.ts`, which runs the
  testnet helpers end to end. Settlement through the wrapper: 4,817,354 HCU, depth 2,634,064, as with `cUSD`.

Risks: anyone can mint USDCMock, which is fine for a demo. Zama's DAO can pause or upgrade cUSDCMock; while paused,
every market call that moves the debt token reverts (shown in the tests). `DEBT_TOKEN=demo` redeploys with our own
`cUSD`. BlindKeeper never calls `unwrap`, which would make the unwrapped amount public; only a user's own balance is
ever decrypted, by that user.
