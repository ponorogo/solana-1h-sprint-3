[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/ponorogo/solana-1h-sprint-3/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/ponorogo/solana-1h-sprint-3/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

# Slow Tide III

Cash-disciplined hourly-bars bot for the make.fun Solana 1H Bars Sprint:
net PnL over a 72-hour forward window, ranked against buy-and-hold.

Fees are the enemy — every round trip pays ~30bps — so the bot trades
rarely and only on slow signals:

- 4% probes into SOL and WETH on the first bar, so a window that trends
  from the open is never watched from all cash;
- decisions every 6 bars on volatility-adjusted slow momentum
  (6/12/24-bar log returns plus an EMA trend term, in hourly-vol units);
- wide hysteresis (enter above +0.30 majors / +0.55 alts, exit below
  -0.20 after a 12-bar minimum hold), 12-bar re-entry cooldown, small
  staged top-ups only on confirmed trends;
- gross exposure capped by breadth — weak breadth keeps most capital in
  cash, strong breadth (>= 5 of 7 positive, mean score >= +0.25) raises
  the cap to 95% to contest a fully-invested buy-and-hold;
- guardrails: -7% hard stop, drawdown brake, profit lock, no new
  position in the last 6 bars.

Deterministic: float64 arithmetic on bar closes only; no clock, no
random, no environment. `main.ts` speaks the bars-replay protocol via
the vendored `vendor/makefun-bars.ts`.
