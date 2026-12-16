# Washout Rotation II — Cash-Default Dip Buying, Melt-Up Regime Switch (Solana Hourly II)

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b) [![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/jehan771/solana-hourly-ii-1216/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b) [![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/jehan771/solana-hourly-ii-1216/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A long-only hourly bot for the 72h forward Solana bars window
(FARTCOIN/JITOSOL/POPCAT/RAY/SOL/WETH/WIF). It must beat buy-and-hold, make at
least 8 trades, and keep drawdown under 25%.

## Strategy

Cash is the default. The bot only buys a washout: a symbol down at least 5%
over 24h or 12h, 1.2% over 6h, or 8% below its 24h high with fresh 6h
weakness, scored in volatility units so quiet majors and wild memes compete
fairly. In a deep basket crash it demands a stronger washout. At most three
positions of about 24% of equity each.

Exits are mechanical: +4.5% take-profit, a trailing stop armed at +2% that
exits on a 0.55% pullback from the peak, a -6% hard stop, a 10-bar time stop,
and a stall exit after 6 bars below -0.5%, with a 3-bar cooldown.

Melt-up guard: if the median symbol is up at least 3% since the window opened
and the basket is not rolling over, sitting in cash would lose to buy-and-hold,
so the bot switches to owning relative strength with only a wide trailing stop
(armed +3%, exits 2% off the peak) and the hard stop. Late in the window, dip
thresholds loosen if fewer than 10 trades have filled, protecting the
8-trade guardrail.

## Validation (local dev only)

Parameters were chosen at the centre of broad plateaus, not at dev peaks:
cold-start 72h slices of the dev window plus a return-mirrored melt-up twin,
rejecting parameter sets that collapsed under small changes. Local dev
grade and slice numbers are reported by the builder; the final window is
forward data that does not exist yet, so no dev number is a final promise.

Deterministic, no network, no clock, no randomness. `vendor/makefun-bars.ts`
is the kit SDK copied unchanged. MIT licensed.
