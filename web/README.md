# BlindKeeper demo page

A split-screen page: the same six borrowers and the same BNB crash in two markets. PublicLend (transparent) is on
the left. BlindKeeper (encrypted) is on the right.

```bash
cd web
npm install
npm run dev       # http://localhost:3000
npm run build     # static site in web/out/, host anywhere
```

## Data sources

- **Replay** (always available): `public/scenario.json`, recorded by `npm run record:demo` in the repo root. The
  recorder runs one crash on the FHEVM mock with the real keeper and liquidator bots and saves what an observer can
  read at each step. It decrypts only `pick`, `minBid`, `winner` and the liquidators' own balances.
- **Live**: appears when `public/deployment.json` exists. `npm run deploy:bsc` writes it. The page then reads the
  contracts on BSC testnet every 6 seconds (public state and logs only). Set `NEXT_PUBLIC_BSC_TESTNET_RPC_URL` at build
  time to use another RPC; the default is `https://bsc-testnet-rpc.publicnode.com`.

## Testing live mode without testnet funds

```bash
npx hardhat node                                       # terminal 1, repo root
RECORD_DEPLOYMENT_OUT=web/public/deployment.json \
  npx hardhat run --network localhost scripts/record-demo.ts
git checkout web/public/scenario.json                  # keep the committed recording
cd web && NEXT_PUBLIC_BSC_TESTNET_RPC_URL=http://127.0.0.1:8545 npm run build && npx serve out
rm public/deployment.json                              # do not commit a local deployment
```
