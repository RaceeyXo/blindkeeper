# BlindKeeper architecture

> **Draft.** Written by Claude from the kickoff prompt because the repo had no `docs/ARCHITECTURE.md`. The owner should
> review it. API names below are the ones in the installed `@fhevm/solidity` 0.14.9; see `docs/DECISIONS.md` for where
> they differ from the kickoff prompt.

## Problem

Confidential lending hides each position's collateral and debt. That breaks liquidation: liquidators can no longer see
who is undercollateralized. Existing FHE lending demos check health one position at a time and decrypt the result,
which leaks every position's health on every check.

## Claim

BlindKeeper reveals **which positions are flagged, and when**, and a little about the rest of their page (D-021, D-023). It never
reveals an amount, a liquidation price or a losing bid.

## Modules

### LendingMarket (`contracts/LendingMarket.sol`)

- One market: collateral cBNB, debt cUSD (both ERC-7984, `euint64` balances, 6 decimals). One position per address.
  On BSC testnet the debt token is Zama's cUSDCMock, the ERC-7984 wrapper of USDCMock (D-024).
- Encrypted `deposit`, `withdraw`, `borrow`, `repay`. Borrow and withdraw are health-checked under encryption and
  **move zero instead of reverting** when they would leave the position unhealthy (D-011).
- Per position: encrypted `collateral`, `debt`, `debtScaled = debt * 1e12` (euint128, D-010), and public
  `lastUpdateBlock` and `flagged`.
- `flag(id, sweepBlock)` is called only by BlindSweep. It flags even if the position changed after the sweep, since
  `liquidate` re-checks health (D-023). Flagged positions cannot borrow or withdraw, but can deposit and repay
  (D-012, D-022).
- `liquidate(id, liquidator, discountBps)` and `unflag(id)` are callable only by the auction (`setAuction`, once).
  `liquidate` pulls the encrypted debt and releases `min(C, D·(1+discount)/P)` collateral only if the debt arrived
  (D-014).
- Price comes from a public oracle (`MockOracle`, 8 decimals). `LT` is public, in basis points.

### BlindSweep (`contracts/BlindSweep.sol`)

For a fixed page `start .. start+count-1` (10 to 19 positions, or the whole book if smaller; D-021):

```
unhealthy_i = C_i * (P * LT)  <  debtScaled_i                    // ebool, euint128
after_j = lowest unhealthy, unflagged index >= j, or NONE     // FHE.select chain, j = count-1 down to 0
r = 4 encrypted random bits (FHE.randEbool)                     // offset in [0, 16), leaves placed mod count
from_r = after_{r mod count}                                    // 16-leaf FHE.select tree
pick = FHE.select(from_r == NONE, after_0, from_r)              // wrap around
FHE.makePubliclyDecryptable(pick)
```

- Only `pick` is made publicly decryptable. It is either the offset of one unhealthy position or `NONE`.
- The keeper (`bots/keeper`) decrypts `pick` through the relayer and calls `finalize(requestId, cleartext, proof)`.
  That verifies the KMS proof with `FHE.checkSignatures` and flags the position in the market.
- A page has one open request at a time. `sweep` reverts `PageBusy` until someone finalizes it, and anyone may,
  so a pick that someone decrypts always becomes a public flag (D-023).
- What leaks per sweep: whether some unflagged position in the page is unhealthy, and which one was picked. Because
  of the random offset, the pick says little about the other positions. A liquidation reveals the pick anyway.

### SealedAuction (`contracts/SealedAuction.sol`)

```
open(flagged position) -> bid* (public bond, encrypted euint16 discount) -> close
  bids:    minBid, winner publicly decryptable -> finalizeClose -> settle (winner, within window) -> liquidate
  no bids: settleFallback (anyone, fixed 8%)    -> liquidate
  winner misses window: bond forfeited, settleFallback at 8%
```

- Running minimum with `FHE.lt` / `FHE.select`; the winner is an `eaddress` kept alongside it. Ties go to the earliest
  bid. Losing bids are never decrypted.
- Value moves only in `LendingMarket.liquidate`, gated on the encrypted result of the debt transfer (D-014, D-015).

### Off-chain and demo pieces

- `bots/keeper`: sweeps windows, decrypts `pick` through the relayer, finalizes.
- `bots/liquidator`: competing liquidators with pluggable bid strategies (D-018).
- `contracts/public/PublicLend.sol`: plaintext twin of the market, to show what a public market leaks (D-016).
- `bots/hunter/heatmap.ts`: the hunter heatmap, PublicLend's liquidation-price map next to BlindKeeper's flags-only
  view (D-017).
- `web/`: the split-screen demo page, replaying a recorded mock run or reading a live deployment (D-019).

## Decryption allow-list

| Value               | Kind              | Who                  |
| ------------------- | ----------------- | -------------------- |
| BlindSweep `pick`   | public decryption | anyone (via relayer) |
| Auction `minBid`    | public decryption | anyone               |
| Auction `winner`    | public decryption | anyone               |
| User's own balances | user decryption   | that user            |

Nothing else is ever decrypted.

## FHEVM APIs used (0.14.9)

- Network config: `ZamaBscConfig` (`@fhevm/solidity/config/ZamaConfig.sol`).
- Public decryption: `FHE.makePubliclyDecryptable(handle)` on chain; off chain,
  `decryptPublicValuesWithSignatures` in `@fhevm/sdk` (relayer `https://relayer.testnet.zama.org` for testnet); back on
  chain, `FHE.checkSignatures(handlesList, abiEncodedCleartexts, decryptionProof)`.
- Inputs: `externalEuintXX` + `FHE.fromExternal(handle, inputProof)`.
- Limits: per-transaction HCU total and depth caps enforced by `HCULimit`.
