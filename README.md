# Sleeper FPL Draft Assistant

Live draft-day tool for an 8-team Sleeper Fantasy Premier League snake draft. Polls the real draft
over Sleeper's public API, tracks picks and my roster, and recommends who to take next based on
positional need and who probably won't survive to my next pick.

Read-only against Sleeper. No backend — CORS is open, so it runs as a static page.

## Running it

```bash
node tools/buildPlayerMap.mjs   # once, and again whenever the rankings CSV changes
node tools/selftest.mjs         # 38 checks over the pure logic, no network needed
bash serve.sh                   # http://localhost:8000
```

A plain `file://` open will not work — fetching the CSV and player map needs an HTTP origin.

League ID, draft ID and username are entered once in Settings and persist in `localStorage`.
`local-config.json` (git-ignored) prefills them; it is deliberately not committed, because this
project's context files live in a public repo.

**Keep the tab visible during the draft.** Chrome throttles timers in hidden tabs to roughly one
per second, so a backgrounded tab polls about once a minute instead of every 6s. The app re-polls
the moment you switch back, but a visible tab stays current.

### Replay mode

The draft is `pre_draft`, so there is no live feed to develop against. `?replay=1` runs a
synthetic 136-pick draft off the rankings:

```
http://localhost:8000/?replay=1&speed=250   # ms per pick; &seed=42 for a repeatable run
```

## How the recommendation works

Deliberately a heuristic, not a model — every number should be explainable while the clock runs.
All constants live in `js/config.js`.

- **Need** (`js/roster.js`) — unfilled starting slots per position. Dedicated slots count fully,
  flex slots fractionally across the positions eligible for them, and urgency rises as remaining
  picks approach remaining starting slots. The league has three *distinct* flex types
  (`FM_FLEX`, `MD_FLEX`, `FMD_FLEX`), so eligibility is modelled per slot rather than as one bucket.
- **Survival risk** (`js/recommend.js`) — with `N` picks until my next turn, a player with fewer
  than `N` undrafted players ranked ahead of them is at real risk. Just counting.
- **Variance** — analyst spread (max − min across the nine columns) as a *qualifier* on risk, never
  folded into the rank: "high risk, analysts agree" reads differently from "high risk, high
  variance". A `200` in an analyst column means unranked by that analyst, not a rank of 200, and is
  excluded from the spread.
- **Don't let this slip** — starred players who are also high risk. The one thing the engine adds
  over a re-sorted list.

## Layout

```
index.html            board, panels, connect form
js/config.js          every tunable constant
js/sleeper.js         API client, ETag-aware polling
js/rankings.js        CSV parsing, sentinel handling, tiers
js/matching.js        CSV row -> Sleeper player_id
js/draftState.js      picks -> whose turn, picks until mine
js/roster.js          roster_positions -> need per position
js/recommend.js       need + risk -> shortlist
js/ui.js              rendering
js/app.js             wiring and the poll loop
tools/buildPlayerMap.mjs  regenerates data/player-map.json
tools/replay.mjs          synthetic draft for offline work
tools/selftest.mjs        logic checks (snake math, need model, engine)
```

## Findings

`SPIKE-FINDINGS.md` records what was measured against the live API — none of it is documented by
Sleeper, whose public docs cover `sport=nfl` only. The load-bearing ones:

- The sport string is **`clubsoccer:epl`**.
- `GET /players/clubsoccer:epl` works (1817 players), so picks resolve by `player_id` rather than
  by fuzzy-matching names during the draft.
- The dictionary spans 135 clubs worldwide and every record claims `competitions: ["epl"]`, so EPL
  membership has to be inferred from the rankings' own club set.
- All 150 ranked players resolve to Sleeper ids, but only after folding ß and Ø by hand — Sleeper's
  own `search_full_name` drops them, rendering `Groß` as `gro`.
