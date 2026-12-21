# Demo video script (about 3 minutes)

Record at 1440×900 or larger, browser zoom 100%. Open the demo with `npm run demo:dev`. Use **Live** mode after the
testnet deploy, or **Replay** before it. Narration is in quotes. Shots are in brackets.

## 0:00 – 0:20 · The problem

[Demo page, top. BNB at $600. Both panels visible.]

"Confidential lending hides everyone's collateral and debt. Good for privacy. But liquidations need to know who is
underwater, so either nobody can liquidate, or someone decrypts everything and the privacy is gone."

## 0:20 – 0:45 · What a hunter sees in a public market

[Point at the PublicLend heatmap and the 'Liquidated below' column.]

"Here is a normal, transparent market. Anyone can read every position, and with it the exact price that liquidates
each one. This map is a hunter's shopping list: $4,700 of debt turns liquidatable at $587.50, $4,500 at $562.50, and
so on."

## 0:45 – 1:05 · The same borrowers, encrypted

[Move to the BlindKeeper panel. Hover a ciphertext handle.]

"Same six borrowers in BlindKeeper. Collateral and debt are FHE ciphertexts. There is no map to draw. Status says
'unknown', for everyone, including the hunter."

## 1:05 – 1:45 · The crash

[Click $580, then $540. Let the event logs fill.]

"BNB falls to $580. On the left, the hunter liquidates Funmi the instant the price crosses, and takes the fixed 8%
bonus.

On the right, the keeper runs an encrypted sweep. It checks every position's health under FHE and reveals exactly one
thing: position 5 is unhealthy. Not by how much, not anyone else's state."

## 1:45 – 2:20 · The sealed auction

[Point at the bid, reveal and settle lines in the BlindKeeper log.]

"Two liquidator bots post a bond and an encrypted discount bid. The contract keeps a running minimum under
encryption. At close, only the winning discount and the winner are decrypted, with a KMS proof checked on chain.
Liquidator B's 6.5% bid is never revealed, to anyone.

Liquidator A settles at 3%. The contract pulls the encrypted debt and releases collateral only if the payment really
arrived, because confidential tokens move zero instead of reverting."

## 2:20 – 2:45 · Results

[Click Play crash to run to $460. Scroll to the tiles and the 'What an observer learns' table.]

"Four liquidations in each market. In the public one the hunter took 8% every time. In BlindKeeper the auction
cleared at 3%, so the borrowers kept the difference. And the observer learned only what any liquidation system has
to reveal: that a position was liquidated, and when."

## 2:45 – 3:00 · Close

[Terminal: `npm test` summary, then BscScan page of a verified contract (after deploy).]

"Contracts verified on BNB Chain testnet, 79 tests, every FHE cost measured against the network's limits. BlindKeeper:
liquidations without the leaks."

## Checklist before recording

- [ ] `npm run record:demo` re-run if contracts changed, and `web/public/scenario.json` committed.
- [ ] Testnet deployed and verified; `web/public/deployment.json` committed; Live mode shows the block number.
- [ ] Keeper and both liquidators running before the price drop (Live mode).
- [ ] Borrowers seeded with `npm run seed:bsc`.
- [ ] Price drops in Live mode: `npm run price:bsc -- 580`, then 540, 500, 460.
