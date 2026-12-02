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
    ├── sync.js       Sync between devices through one secret GitHub Gist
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

## v4 — Top Picks (team markets first)
- **Top Picks** replaces the Misreads board on the Slate: always at least 4 team bets
  (winner, spread, total) on the next games to tip off, ranked by tier then score.
  If the current US day has fewer than 4 (or all games have started), it also scans the next day.
- Shared tiers in `Sig.tier` (used by Top Picks, Slate cards, Deep Dive, Analyzer):
  ◎ Misread (1 unit) · ▲ Lean (½ unit) · ○ Best available (¼ unit or skip). 1 unit = 1% of bankroll.
  Lean = edge ≥ 1.5%, at least 2 signals for and fewer against, no big line move.
- Selection: every Misread/Lean, then one per game, then a second market type per game,
  flagged games (big line move / edge > 10%) last. Max one side and one total per game.
- Player props stay available but are marked "Higher risk", collapsed in Deep Dive, and left
  out of Top Picks. My Bets now shows record by market and by tier.

## v5 — Team totals, better edge finding, pick tracker + export
- **Team Total** market (Analyzer tile, Deep Dive fair lines, Top Picks "team total angles").
  ESPN has no team-total odds, so the line is estimated from spread + total (nearest .5).
  Enter your book's line and price. Model: mean = (total ± margin) / 2,
  SD = √((SD_TOTAL² + SD_MARGIN²) / 4) ≈ 11.2. Signals: adjusted scoring, recent scoring,
  schedule spot, implied line movement.
- **Rotation-aware injuries**: every Out/Doubtful player who averaged 12+ min in the team's
  last 5 box scores moves the line (pts and minutes weighted, diminishing returns, cap 9).
  Falls back to team leaders when box scores are missing. See `Model.CONST.INJ_*`.
- **Robustness**: each pick's edge is recomputed at 30% model trust. "Holds" adds to the score.
- **Model vs BPI conflict**: a warning (and score penalty) when our pure model and ESPN BPI
  disagree by 20+ points on the home win chance. BPI accounts for injuries and lineups.
- **Pick tracker** (My Bets): every Top Pick and team-total angle is logged at first-seen
  line and price, graded ~2.5 h after tip-off, with closing line and CLV.
  Export: "Export for review (JSON)" and "Export CSV". Save to `Coding\NBA\exports`.

## v6 — Sync between devices (GitHub Gist)
Data lives in each browser's localStorage, per device and per address (file:// and https:// are
separate). Sync keeps them together through one secret gist (`courtedge-data.json`).
- Setup: GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) →
  Generate new token (classic). Tick only `gist`. Paste it in Settings → Sync on every device.
  The first device creates the gist; the others find it with the same token.
- Merge, never overwrite: bets by id (newest `updatedAt` wins, deletes leave a tombstone in
  `ce_tombstones_v1`); pick tracker by key (graded beats pending, earliest first-seen price kept);
  synced settings by last change (`syncUpdatedAt`). Theme and auto-refresh stay per device.
- Triggers: on open, on returning to the tab, coming back online, 4 s after any change, every 5 min.
- Token is stored in `ce_sync_v1` on the device only, sent only to api.github.com, and never
  exported. Revoke it on GitHub at any time.
