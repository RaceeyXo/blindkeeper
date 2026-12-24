# Demo video script (target 2:45, limit 3:00)

Record at 1440×900 or larger, browser zoom 100%, in **Live** mode on BSC testnet. If a shot uses Replay, say so on
screen. Narration is in quotes, shots in brackets. The payoff lands before 1:00.

## 0:00 – 0:15 · Funmi's problem

[Demo page, public panel, Funmi's row and its trigger price.]

"This is Funmi. She borrowed $4,700 against her BNB. On a public market, everyone can see the exact price that
liquidates her: $587.50. A bot is already waiting there."

## 0:15 – 0:30 · What it costs her

[Drop the price to $580. The hunter's line appears.]

"BNB touches $580 and the bot takes her position with a fixed 8% bonus. That is $376 of her money."

## 0:30 – 0:55 · The same crash, encrypted (the moment)

[Cut to the BlindKeeper panel. Ciphertext handles, then the pick, then the settle line.]

"Same loan, same crash, on BlindKeeper. Nobody can see her trigger. The contract finds her position without decrypting
it, and liquidators bid against each other in secret. Here the winning bid is 3%. She pays $141, not $376."

## 0:55 – 1:35 · How it works

[Diagram: sweep, auction, settle.]

"Zama's FHE lets the contract check a whole page of loans while they stay encrypted. It reveals one thing: which
position is unhealthy. Not the amount, not by how much. Nobody can choose which borrower it checks. Bids are encrypted
too. Only the winner and the winning discount are ever decrypted. Losing bids never are."

## 1:35 – 2:05 · She can still save it

[Repay while flagged, then settle. Balances do not move.]

"And a flag is not a sentence. If Funmi repays, or the price recovers, the contract checks her health again before it
settles. If she is healthy, nothing moves."

## 2:05 – 2:30 · What stays private

[The 'What an observer learns' table.]

"Amounts, liquidation prices and losing bids stay encrypted. What is public: who has a position, who was flagged and
when, and who won."

## 2:30 – 2:45 · Close

[BscScan: verified contracts and the settle transaction. Then the live URL.]

"Live on BNB Smart Chain testnet, verified, 87 tests. BlindKeeper. Liquidations without the leaks."

## Notes

- $376 and $141 are 8% and 3% of $4,700. The 3% is what our demo bot bids, not a market result. Say "here".
- Re-check every figure against the final recording.

## Checklist before recording

- [ ] Testnet deployed and verified; `web/public/deployment.json` committed; Live mode shows the block number.
- [ ] Keeper and both liquidators running before the price drop.
- [ ] Borrowers seeded with `npm run seed:bsc`.
- [ ] A flagged position ready for the repay shot.
- [ ] Price drops: `npm run price:bsc -- 580`, then 540, 500, 460.
