# BlindKeeper

**Liquidations for confidential lending, without the leaks.** Built with Zama FHEVM on BNB Chain for the Zama track
of the BNB Chain Privacy Hackathon.

Confidential lending hides each position's collateral and debt. That also hides who is undercollateralized, so nobody
can liquidate, and the market goes insolvent. The usual fix decrypts positions to check them, and that throws the
privacy away. BlindKeeper checks health under encryption and sells unhealthy positions in a sealed-bid auction.

**Claim:** BlindKeeper never reveals an amount, a liquidation price or a losing bid. It reveals which positions are
flagged and when, and a little about the rest of that page (see Known limitations).

## How it works

```
 price drops
     │
     ▼
 BlindSweep.sweep(page of 10 to 19 positions)           all under FHE, nothing decrypted
   unhealthy_i = C_i · P · LT  <  D_i · 1e4 · 1e8          (euint128)
   pick = first unhealthy from an encrypted random offset   (FHE.select chain, FHE.randEbool)
          or NONE; one open request per page
   makePubliclyDecryptable(pick)                            ◄── the only value revealed
     │  keeper: relayer decrypts pick, KMS signs
     ▼
 BlindSweep.finalize(pick, proof) ──► LendingMarket.flag(position)   (owner can still repay or top up)
     │
     ▼
 SealedAuction  open ─► bid* (public bond + encrypted discount) ─► close
   running min with FHE.lt / FHE.select; winner kept as an eaddress
   reveal only minBid and winner (KMS proof); losing bids are never decrypted
     │
     ▼
 LendingMarket.liquidate(winner, discount)
   re-check health under encryption: if the price recovered or the owner cured it, nothing moves
   pull the encrypted debt from the winner, then release
   min(C, D · (1 + discount) / P) collateral only if the debt actually arrived   (gated on the ERC-7984 result)
   leftover collateral stays with the borrower
   no bids, or the winner doesn't settle in time: anyone liquidates at a fixed 8%
```

What each party can learn:

| Fact                                          | Public market | BlindKeeper |
| --------------------------------------------- | ------------- | ----------- |
| Who has a position                            | public        | public      |
| Collateral and debt of each position          | public        | hidden      |
| Exact price that liquidates each position     | public        | hidden      |
| Which positions are close to liquidation      | public        | hidden      |
| That a position is being liquidated, and when | public        | public      |
| Liquidators' losing bids                      | –             | hidden      |
| Winning liquidator and discount               | public        | public      |

Decrypted, ever: BlindSweep's `pick`, the auction's `minBid` and `winner` (public decryption), and each user's own
balances (user decryption). Nothing else, including in tests.

## Demo

`web/` is a split-screen page: one BNB crash hitting two markets with the same six borrowers. In PublicLend
(transparent), a hunter reads every liquidation price and takes the fixed 8% the moment each is crossed. In
BlindKeeper, the same positions are ciphertext handles. The keeper's sweeps reveal one index at a time, and two
liquidator bots win them in sealed auctions at 3%. The borrowers keep the difference.

```bash
npm run demo:dev        # replay of a recorded run: http://localhost:3000
```

The replay comes from `npm run record:demo`. It runs the real contracts, keeper and liquidator bots on the FHEVM mock
and records what an observer could read. After `deploy:bsc`, the page also offers **Live**, reading the testnet
contracts directly. See [`web/README.md`](web/README.md).

## Repository

| Path                                            | What it is                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `contracts/LendingMarket.sol`                   | Confidential lending: encrypted deposit, withdraw, borrow, repay, liquidate    |
| `contracts/BlindSweep.sol`                      | Encrypted health check over a fixed page of positions; only `pick` is revealed |
| `contracts/SealedAuction.sol`                   | Sealed-bid liquidation auction; only `minBid` and `winner` are revealed        |
| `contracts/public/PublicLend.sol`               | Plaintext twin of the market, for comparison                                   |
| `contracts/MockOracle.sol`                      | Public price feed, 8 decimals, owner-only `setPrice`                           |
| `contracts/tokens/ConfidentialUSD.sol` / `…BNB` | `cUSD` / `cBNB`, ERC-7984 demo tokens with a faucet (cUSD: tests and fallback) |
| `contracts/mocks/`                              | Local stand-ins for Zama's USDCMock and cUSDCMock, for tests                   |
| `contracts/spikes/HealthSpike.sol`              | Phase 1 spike of the sweep                                                     |
| `bots/keeper/`                                  | Keeper: sweep, public decryption through the relayer, finalize                 |
| `bots/liquidator/`                              | Liquidators: open, bid, reveal, settle, by strategy                            |
| `bots/hunter/`                                  | Hunter heatmap: what a hunter can see in each market                           |
| `web/`                                          | Split-screen demo page (Next.js, static export)                                |
| `docs/ARCHITECTURE.md`                          | Design                                                                         |
| `docs/DECISIONS.md`                             | Every decision, with measured FHE limits and known limitations                 |

## Install and test

Requires Node.js 22.23.4 or later.

```bash
npm install
npm run compile
npm test           # 91 mock-mode tests, including the HCU limit probes
npm run lint
npm run build:ts
```

## Measured limits

Per-transaction caps on BSC testnet (read on chain, same as the mock): 20,000,000 HCU total, 5,000,000 depth.

| Operation                                    | HCU              | Depth            |
| -------------------------------------------- | ---------------- | ---------------- |
| Sweep, per position                          | 966,064          |                  |
| Random offset, per sweep                     | about 1,000,000  |                  |
| Largest page (19)                            | 19,366,248       | 2,286,032        |
| Bid (first / later)                          | 88,032 / 310,032 | 88,000 / 255,000 |
| Settle (liquidate, with the health re-check) | 4,817,354        | 2,634,064        |

The largest page uses 97% of the cap, so `PAGE_SIZE` cannot grow without splitting the sweep.

Details: `docs/DECISIONS.md`, D-007, D-010, D-014, D-015, D-023.

## Running on BSC testnet

```bash
cp .env.example .env      # PRIVATE_KEY (funded with tBNB), BSC_TESTNET_RPC_URL, SEPOLIA_RPC_URL, ETHERSCAN_API_KEY
npm run compile
npm run deploy:bsc        # all contracts; writes deployments/bsc-testnet.json and web/public/deployment.json
npm run verify:bsc        # verifies them on BscScan
npm run seed:bsc          # the demo's six borrowers, in both markets

BLINDSWEEP_ADDRESS=0x... npm run keeper
LIQUIDATOR_KEY_VAR=LIQUIDATOR_A_KEY LIQUIDATOR_STRATEGY=fixed:300 npm run liquidator
LIQUIDATOR_KEY_VAR=LIQUIDATOR_B_KEY LIQUIDATOR_STRATEGY=random:200-900 npm run liquidator
npm run heatmap           # JSON: PublicLend price map vs BlindKeeper flags
npm run price:bsc -- 540  # crash the shared oracle; watch it in the demo's Live mode
```

On testnet the debt token is **Zama's own cUSDCMock** (`0xbD875FBC6048461f703691793049Da082CeF9e78`), the confidential
wrapper of USDCMock (`0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`), both 6 decimals. `deploy:bsc` checks it first
(decimals, 1:1 rate, underlying, not paused) and funds the market by minting USDCMock and wrapping it. The public twin
lends USDCMock itself, so both markets lend the same dollar. `DEBT_TOKEN=demo` deploys BlindKeeper's own `cUSD`
instead, in case Zama pauses theirs (D-024). Local tests use `cUSD` and stand-ins in `contracts/mocks/`.

The liquidator keys need tBNB for gas and auction bonds (0.001 tBNB each by default). On start each mints 100,000
USDCMock and wraps it to cUSDCMock (or uses the demo faucet with `DEBT_TOKEN=demo`).

`npm run spike:bsc` runs the Phase 1 spike: it deploys `HealthSpike`, opens 4 encrypted positions, sweeps, decrypts
`pick` through the Zama relayer and verifies the KMS proof on chain, printing gas, decryption latency and the live HCU
caps.

## Known limitations

- A sealed-auction winner who settles without enough cUSD moves nothing and still gets their bond back. The auction
  cannot see the failed payment without decrypting it. The position is re-flagged and re-auctioned (D-015).
- `NONE` reveals that every unflagged position in the page is healthy at the current price. A pick starts from an
  encrypted random offset, so it reveals which position is unhealthy but only a little about the others: a pick of
  `j` makes it somewhat more likely that the positions just before `j` are healthy. The offset is drawn from 16
  values and reduced mod the page size, so for a page of 10 some offsets are twice as likely as others (D-023).
- A pick that anyone decrypts cannot be dropped: the page's next sweep waits until someone finalizes it, and the
  keeper does. Finalizing an old pick can flag a position that has since recovered; it is spared at settlement but
  cannot borrow or withdraw until the auction ends (D-023).
- Pages are fixed so a caller cannot sweep one named borrower. A book with fewer than 10 positions is a single page,
  so privacy there is only as good as the number of positions in it.
- Bidders are public through their bonds; their bids are not.
- The oracle is a mock with an owner-set price.

## Built with

- [`zama-ai/fhevm-hardhat-template`](https://github.com/zama-ai/fhevm-hardhat-template) (Hardhat 3, viem)
- `@fhevm/solidity` 0.14.9 and `@fhevm/sdk` 0.14.9
- `@openzeppelin/confidential-contracts` (ERC-7984)
- Next.js 16 for the demo page

## License

[BSD-3-Clause-Clear](LICENSE), inherited from the Zama template. Contracts are MIT.
