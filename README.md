# CourtEdge — NBA Bet Analyzer

Open `index.html` by double-clicking it. No install and no server needed. An internet connection is required for live data.

## Files
```
nba-bet-analyzer/
├── index.html        App shell + navigation
├── css/styles.css    Design system (dark/light themes)
└── js/
    ├── math.js       Normal / Poisson / NegBin, odds conversion, EV, Kelly, verdicts
    ├── parse.js      Turns ESPN JSON into small objects
    ├── model.js      Team model (winner/spread/total) + player prop model
    ├── signals.js    Market Misreads: season DB, SRS, luck, schedule spots, hold %, CLV
    ├── api.js        ESPN fetch, 15s timeout, cache, offline fallback
    ├── store.js      Saved bets, settings, auto-settlement, stats
    ├── ui.js         Formatting + SVG components (edge gauge, charts)
    └── app.js        Screens: Slate, Analyzer, Game Deep Dive, My Bets, Settings
```

## Data sources (ESPN public endpoints, unofficial)
- Scoreboard (games, live scores, DraftKings lines incl. opening line)
- Standings (team ratings), Game summary (injuries, leaders, BPI, box score)
- Team roster, Player game log (props)

## Tuning (js/model.js → Model.CONST)
- `HCA` home-court points (2.2) · `SD_MARGIN` (12.5) · `SD_TOTAL` (18.5)
- `SHRINK_K` early-season regression (8) · `B2B_PTS` (1.5) · `BPI_WEIGHT` (0.4)
- "Model trust" (Settings) = how much the final number trusts the model vs the sportsbook line (default 40%).

## Verdicts
Edge = model probability − break-even (1 ÷ decimal odds)
Strong Value ≥ 4% · Lean 1.5–4% · Pass −3–1.5% · Avoid < −3% · Check News > 10%

Data is saved in this browser only (localStorage). Use Export in My Bets / Settings for backups.

## Market Misreads (v2)
A bet appears on the Slate board only if: edge ≥ 1.5%, edge < 10%, at least 3 signals agree
(and no more than `agree − 3` point the other way), and the line has not moved sharply since open.
Side signals: SRS vs market · record vs scoring (Pythagorean luck) · schedule spot · line movement · ESPN BPI.
Total signals: opponent-adjusted scoring · last-5 game totals · line movement.
Thresholds live in `js/signals.js → Sig.CONST`.

First run downloads each past day of the season once (cached permanently afterwards).

## Hold % and CLV
Hold = 1 − 1 / (1/oddsA + 1/oddsB). About 4.5% is standard.
CLV = your bet's expected return measured with the closing market's no-vig probability
(line differences converted with a normal model). Closing lines are captured automatically from
the final game report when you press Update Results. For props, enter the closing price under Edit.

## v3 — simplification
- Slate cards show one answer per game: a **Misread** (price edge + 3 signals) or "No misread"
  with the closest candidate's signal dots. No separate price-only verdict on the Slate.
- Analyzer: verdict + one-line reason on top, a "Price edge only / Market Misread" note,
  then tabs: Why · Market check · Charts. Extra warnings collapse under "N more notes".
- Deep Dive best bets: top 2 shown, the rest under "Show all N markets".
- Model Trust locked at 40% (Settings → Advanced). Unlocking asks for confirmation.
- Kelly stake sizing off by default. Saving a stake above the max-stake cap asks to confirm.
- Settings migration (`v: 3` in `ce_settings_v1`) resets old saved Kelly / Model Trust values once.
