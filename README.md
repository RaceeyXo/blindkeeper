# BlindKeeper

A liquidation layer for confidential (FHE) lending markets on BNB Chain, built with Zama FHEVM. Entry for the Zama
track of the BNB Chain Privacy Hackathon.

Confidential lending hides collateral and debt, which also hides who is undercollateralized. BlindKeeper checks the
health of a whole batch of positions under encryption and reveals only one thing: the index of one unhealthy position,
or NONE. Liquidators then bid encrypted discounts in a sealed auction, and losing bids are never decrypted.

**Claim:** BlindKeeper leaks only what any working liquidation system must leak: that a position was liquidated, and
when.

- Design: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Decisions and measured limits: [`docs/DECISIONS.md`](docs/DECISIONS.md)

## Status

**Phase 1 (spike).** `HealthSpike` sweeps a batch of encrypted positions and makes only `pick` publicly decryptable.
Mock-mode tests pass. The BSC testnet run is still to come.

| Contract                               | What it is                                                          |
| -------------------------------------- | ------------------------------------------------------------------- |
| `contracts/MockOracle.sol`             | Public price feed, 8 decimals, owner-only `setPrice`                |
| `contracts/tokens/ConfidentialUSD.sol` | `cUSD`, ERC-7984 demo token with a faucet                           |
| `contracts/tokens/ConfidentialBNB.sol` | `cBNB`, ERC-7984 demo token with a faucet                           |
| `contracts/spikes/HealthSpike.sol`     | Encrypted batch health check plus select-pick, the BlindSweep spike |

## Requirements

- Node.js 22.23.4 or later

## Install and test

```bash
npm install
npm run compile
npm test          # mock-mode tests, includes the batch-size limit probe
npm run lint
```

## BSC testnet spike

```bash
cp .env.example .env   # fill in PRIVATE_KEY (funded with tBNB), BSC_TESTNET_RPC_URL, SEPOLIA_RPC_URL
npm run compile
npm run spike:bsc
```

The script deploys `MockOracle` and `HealthSpike`, opens 4 encrypted positions, runs one sweep, publicly decrypts
`pick` through the Zama relayer, and verifies the KMS proof on chain. It prints the gas used, the decryption latency,
and the live per-transaction HCU caps. Set `SPIKE_PROBE_UP_TO=16` to also find the largest batch that fits. Set
`SPIKE_ADDRESS` to reuse a deployed spike.

## Built with

- [`zama-ai/fhevm-hardhat-template`](https://github.com/zama-ai/fhevm-hardhat-template) (Hardhat 3, viem)
- `@fhevm/solidity` 0.14.9 and `@fhevm/sdk` 0.14.9
- `@openzeppelin/confidential-contracts` (ERC-7984)

## License

[BSD-3-Clause-Clear](LICENSE), inherited from the Zama template. Contracts are MIT.
