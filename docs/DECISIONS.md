# Decisions

Each entry: what we chose, why, and the evidence. Newest last. "Prompt" means the Phase 1 kickoff prompt.

## D-001: Toolchain follows the current official template (Hardhat 3 + viem + `@fhevm/sdk`)

- `zama-ai/fhevm-hardhat-template` (imported at commit `6243e61`, 2026-12-16) is now **Hardhat 3, viem and
  `node:test`**, with `@fhevm/hardhat-plugin-v3` 0.14.1 and **`@fhevm/sdk` 0.14.9**.
- The prompt asks for ethers v6 and "the Zama relayer SDK". `@fhevm/sdk` is the relayer SDK's successor (its README
  still calls itself the Relayer SDK) and ships both a viem adapter (`@fhevm/sdk/viem`) and an ethers adapter
  (`@fhevm/sdk/ethers`).
- Choice: keep the template's viem stack for tests and scripts so we stay on the supported path. Bots can still use
  ethers v6 through `@fhevm/sdk/ethers` if the owner prefers. **Open question for the owner.**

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
