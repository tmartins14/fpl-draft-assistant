# Sleeper FPL Draft Assistant

Live draft-day tool for an 8-team Sleeper Fantasy Premier League snake draft. Polls the real draft
over Sleeper's public API, tracks picks and my roster, and recommends who to take next based on
positional need and who probably won't survive to my next pick.

Read-only against Sleeper. No backend — CORS is open, so it runs as a static page.

## Running it

```bash
node tools/buildPlayerMap.mjs   # once, and again whenever the rankings CSV changes
python3 tools/build_targets.py  # once, and again whenever content/ or aliases.json changes
node tools/selftest.mjs         # 77 checks over the pure logic, no network needed
node tools/compareEngines.mjs   # where v2 disagrees with the old rank-order engine
bash serve.sh                   # http://localhost:8000
```

A plain `file://` open will not work — fetching the CSV and player map needs an HTTP origin.

League ID, draft ID and username are entered once in Settings and persist in `localStorage`.
`local-config.json` (git-ignored) prefills them; it is deliberately not committed, because this
project's context files live in a public repo.

**Refresh** in the top bar re-reads everything from scratch — the league, which draft is current,
the rosters, your `roster_id` and draft slot — and drops cached ETags. Use it after resetting a
league or re-drafting. Marks and settings survive. The app also detects a reset on its own: it
re-checks the league about once a minute, and treats the pick count going backwards as a reset.

**Reset**, next to it, is the opposite: it clears your star/flag/must/never marks and disconnects
(asks for confirmation first — it can't be undone). "Drafted" status is never stored locally, only
derived live from Sleeper's picks, so there's no way to reset it while staying connected; it would
just reappear on the next poll. Use Reset when you're moving on to a new draft, not to fix a
stale-looking one (that's Refresh). It drops the saved draft id but keeps your league id and
username, so the next Connect re-derives whatever draft the league currently points at.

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

Deliberately a heuristic, not a model — every number should be explainable while the clock runs,
and every shortlist row shows its reasons. All constants live in `js/config.js`.

The engine asks **"how much better is this player than whoever I'd still get at this position next
time round?"** rather than "who is best?". That matters because tiers 5 and 7 hold 58 of the 150
players and each spans about four rounds — consensus rank is nearly flat across them, so ordering
by it is arbitrary exactly where most picks happen.

- **Value** — `exp(-agg / VALUE_DECAY)`. Exponential, not linear: linear normalisation compresses
  the whole elite tier into a few percent and lets positional need outvote talent.
- **Need** (`js/roster.js`) — unfilled starting slots per position. Dedicated slots count fully,
  flex slots fractionally across the positions eligible for them, and urgency rises as remaining
  picks approach remaining starting slots. Three *distinct* flex types (`FM_FLEX`, `MD_FLEX`,
  `FMD_FLEX`) so eligibility is per slot, not one bucket. Normalised before weighting.
- **The market** (`js/market.js`) — every opponent's roster is known, and `computeNeeds` is pure,
  so it runs for them too. Their need is blended with the observed positional run rate over the
  last dozen picks to estimate what each team picking before you takes.
- **Survival** — the product over intervening picks of not being taken, given that demand and a
  decay over how many better players share your position.
- **Drop-off** — value minus the expected best survivor at that position. This is the sort key,
  and it's what makes taking a forward over a better-ranked midfielder correct when the forwards
  are about to go.
- **Variance** — analyst spread (max − min across the nine columns) as a *qualifier* on risk, never
  folded into the score. A `200` means unranked by that analyst, not a rank of 200.

### Marks

One scale, mutually exclusive, persisted in `localStorage`:

| | meaning |
|---|---|
| 🔒 | **Must draft.** Pinned to the top once its window opens — at most one round before their expected round, or once the tier above them is gone by your next turn. |
| ★ | Lean toward — a ×1.15 thumb on the scale. |
| ⚑ | Lean away — ×0.65. Still visible if they slide far enough to be real value. |
| 🚫 | **Do not draft.** Excluded outright unless they're two tiers better than the next player, or two rounds past where they should have gone. |

### Goalkeepers

GK need is held at **zero until your final pick**, and on that pick — if the slot is still empty —
the shortlist shows only keepers. Waiting is free: ~122 keepers sit at EPL clubs and the league
consumes at most 8. The first mock draft in the test league ended with no goalkeeper at all, which
is the failure this prevents.

## Articles

A neutral research layer, separate from the recommendation engine. It never assigns a verdict —
it only records who each pasted article named and what it said, so star/flag stays the only
"I like/dislike this player" signal.

- Paste an article's text into `content/<stem>.md`. The filename is the tag — `sleepers`,
  `ride-or-die`, `undervalued`, `diamonds`, `values`, `do-not-draft`, `overvalued`, `worsened`,
  `love-but-cant-draft`, `transfers`, or `team-<club>` (e.g. `team-arsenal`). Unrecognised stems
  are skipped with a warning.
- Write its companion summary by hand at `content/<stem>.summary.md`:
  ```markdown
  # Article Title
  - a bullet
  - another bullet
  ```
  Missing summaries aren't an error — the card still appears with a prettified title, mention
  chips, and a "summary pending" note.
- Maintain `aliases.json` (repo root, `{"mention string": "canonical-ish name"}`) for first
  names, nicknames, or accent variants you want prose scanning to catch — build_targets.py
  resolves the value through the same name index it uses for everything else.
- Run `python3 tools/build_targets.py`. It writes `data/targets.json`, printed summary included.
  Refresh the browser — the **Articles** tab (top bar) shows one card per article, and the board
  gains a 📄 mention count per player (🕒 = also named in the transfers roundup, possibly stale;
  ❗ = named in both a positive- and negative-tinted article), plus matching board filters. No
  `data/targets.json` present, board works exactly as before.

## Draft grades

Once `draft.status` is `complete`, a third tab appears: a letter grade per team (curved against
your own league, so it always spans A+ to F regardless of how close the draft actually was), a
GK/D/M/F strength breakdown, a projected record out of 38 games, and each team's biggest steal
and reach — all computed live from the draft's own pick feed (`js/analysis.js`), never from
current rosters, so a trade later in the season can't quietly reshuffle a *draft* grade.

- **Dual-eligible players** — Sleeper's `fantasy_positions` (e.g. Szoboszlai is D/M — about a
  quarter of the ranked pool is dual-listed) can fill a slot for either position. The board shows
  `D/M` in the position column and matches both filter tabs; slot-filling (`js/roster.js
  fillSlots`) processes picks in draft order rather than by how many slots a player is eligible
  for — an eligibility-count sort would push every dual-eligible player, however good, to the
  back of the queue and let single-position bench filler grab flex slots ahead of them. Position
  strength then credits a starter to whichever dedicated slot they actually fill, not just their
  primary position.
- **Steal/reach** — for every ranked pick, `delta = pick number - consensus rank`. A big positive
  delta means the player fell well past their rank (a steal); a big negative delta means they
  went well before it (a reach). Goalkeepers and any pick outside the top 150 are never
  candidates — there's no rank to compare against, same stance the board already takes on GK.
- **Projected record** — not a schedule simulation (there's no fixture list to simulate). Each
  team's strength is z-scored against the league and pushed through a logistic curve centred on
  .500, so the league's win totals land close to a real zero-sum table. It's for bragging rights,
  not a forecast.
- **The narrative** — the grade/record/steal/reach numbers are all live, but the trash-talk and
  praise prose under each team card is hand-written, not generated, in
  `content/draft-analysis.json` (keyed by `roster_id`, same optional/degrade-gracefully loading
  as `data/targets.json` — missing file just means numbers with no blurb). Run
  `node tools/analysisPreview.mjs` to print the current real numbers before rewriting it, e.g.
  after a redraft or a league reset.

## Layout

```
index.html            board, panels, connect form
js/config.js           every tunable constant
js/sleeper.js          API client, ETag-aware polling
js/rankings.js         CSV parsing, sentinel handling, tiers
js/matching.js         CSV row -> Sleeper player_id
js/draftState.js       picks -> whose turn, picks until mine
js/market.js           opponent needs, positional runs, survival probability
js/roster.js           roster_positions -> need per position
js/recommend.js        value + drop-off + need + marks -> shortlist
js/articles.js         targets.json -> playerId join, article sort/group, disagreement threshold
js/analysis.js         completed draft -> grades, position strength, steals/reaches, records
js/ui.js               rendering
js/app.js              wiring and the poll loop
tools/buildPlayerMap.mjs   regenerates data/player-map.json
tools/build_targets.py     regenerates data/targets.json from content/ + aliases.json
tools/replay.mjs           synthetic draft for offline work
tools/selftest.mjs         logic checks (snake math, need model, engine, marks, draft grades)
tools/compareEngines.mjs   v1-vs-v2 disagreement report over a simulated draft
tools/analysisPreview.mjs  prints real draft-grade numbers, for writing/checking draft-analysis.json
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
