# BlindKeeper: working rules

> **Draft.** Written by Claude from the kickoff prompt because the repo had no `CLAUDE.md`. The owner should review it;
> where it and the owner disagree, the owner wins.

BlindKeeper is a liquidation layer for confidential (FHE) lending markets, built for the Zama track of the BNB Chain
Privacy Hackathon. Submissions close 2027-01-15 23:59 UTC; target submission is 2027-01-14.

Read `docs/ARCHITECTURE.md` (design) and `docs/DECISIONS.md` (choices made and why) before changing contracts.

## Stack

- Solidity 0.8.27, `@fhevm/solidity` (Zama FHEVM), Hardhat 3, based on `zama-ai/fhevm-hardhat-template`.
- Network config: inherit `ZamaBscConfig` (BSC mainnet 56, BSC testnet 97, local 31337).
- Confidential tokens: ERC-7984 from `@openzeppelin/confidential-contracts`.
- Tests: `node:test` + viem + `@fhevm/hardhat-plugin-v3` mock (cleartext) mode.
- Off-chain: TypeScript, viem, `@fhevm/sdk` (the successor of `@zama-fhe/relayer-sdk`).

## Commands

```bash
npm run compile     # hardhat build
npm test            # mock-mode tests
npm run lint        # eslint + prettier
npm run build:ts    # type-check
npm run spike:bsc   # Phase 1 spike against BSC testnet (needs .env)
```

## Hard rules

1. **Decryption allow-list.** Nothing is ever decrypted except:
   - BlindSweep's `pick` (public decryption),
   - SealedAuction's `minBid` and `winner` (public decryption),
   - a user's own balances (user decryption).
     If another value seems to need decryption, stop and ask the owner. Tests follow the same rule.
2. **ERC-7984 transfers never revert on insufficient balance; they move zero.** Every release of value must be gated on
   the transfer's encrypted result (the `euint64 transferred` it returns, compared with the amount requested).
3. **Tests before deploy.** Every contract has mock-mode tests before it is deployed anywhere.
4. **Secrets.** `.env` is never committed; `.env.example` lists every variable with a placeholder.
5. **Docs over memory.** FHEVM API names change between versions. When the docs or the installed library differ from a
   prompt or from `docs/ARCHITECTURE.md`, follow the library and record the difference in `docs/DECISIONS.md`.
6. **Small commits**, one concern each, with clear messages.
7. **Phase gates.** Do not start a phase until the owner has signed off on the previous one.

## FHE conventions

- After every FHE op whose result is stored, call `FHE.allowThis` on it; grant other contracts or users access
  explicitly with `FHE.allow` / `FHE.allowTransient`.
- Encrypted arithmetic wraps silently. Widen before multiplying (see the euint128 decision in `docs/DECISIONS.md`).
- Watch the per-transaction HCU limits (total and depth). Measure them with `fhevm.computeTransactionHCU(txHash)` in
  tests when adding loops over encrypted data.
- Use `FHE.select` instead of branching on encrypted values. Never `require` on an encrypted condition.
