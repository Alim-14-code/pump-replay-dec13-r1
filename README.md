# Second-Push Breadth Scalper — pump.fun 6h paper replay

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Alim-14-code/pump-replay-dec13-r1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Alim-14-code/pump-replay-dec13-r1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): the harness sends a `hello`, then one `batch` per
slot with events, marks, fills and the account, and the bot answers with
`orders` for that slot. It trades 10 SOL of paper money on pump.fun bonding
curves; orders fill two slots after the decision slot.

## Strategy: buy the broad second push, leave fast

Most launches die, and the first vertical candle is usually one wallet. This
bot ignores the launch spike and waits for a second push that is *broad*
rather than loud. A coin becomes a primary candidate only when all of these
hold at once:

- it is 100–20,000 slots old and still within 8% of its peak price;
- its price is 1.5x–4.0x the launch price and the curve holds 5–60 SOL of
  real reserves, so there is something to sell into;
- over the last 500 slots it saw at least 8 buys from at least 6 distinct
  buyers, at least 1.5 SOL of buying, buys are at least 65% of flow, and no
  single buy is more than 30% of the buy volume;
- the creator has not sold.

Stake is 0.99% of the coin's real SOL reserve (just under the 1% order cap),
capped at 0.30 SOL, with 600 bps max slippage. At most 5 positions, at most 2
new entries per batch, at most 2 entries per coin.

Exits are deliberately quick, because in this market momentum decays in
minutes: sell everything at +20% (net of estimated fees), or once the
position has been up 12% and gives back 10% from its peak value, or at a
−10% hard stop, or after 2,500 slots, or when the coin has not traded for
600 slots without being green, or if the creator sells while the position is
under +10%. Sells allow 1,500 bps slippage so exits actually land.

## Guardrail pacing

The primary signal alone does not reach 20 distinct round trips inside a
6-hour window, so the bot tracks its distinct-coin pace against slots
elapsed. When it falls behind one new coin per 4,000 slots, it takes the best
looser-signal coin it has never traded (age ≥50 slots, ≥1.5 SOL real
reserves, 1.15x–5x launch, ≥5 buys from ≥4 buyers in 500 slots, ≥55% buy
share, no buy over 50% of flow) at a small 0.02 SOL stake with a 1,200-slot
max hold. Breadth is bought cheaply; the main edge is not diluted.

## Determinism and layout

No clock, no network, no randomness: decisions depend only on the
hello/batch/orders/slot stream. `main.ts` wires the protocol, `strategy.ts`
holds all logic, and `vendor/makefun-bot.ts` is the kit's SDK shim, vendored
unchanged. Runs on Node 22 as-is: `node main.ts`.

On the kit's dev window with a local replay engine this configuration made
about +0.35 SOL over 109 round trips on 101 distinct coins with ~1.3% max
drawdown; each 6-hour quarter of that window produced 24–25 distinct coins.
The final window is unseen, so those numbers are a sanity check, not a
promise.
