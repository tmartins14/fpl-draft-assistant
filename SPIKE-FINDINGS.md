# Phase 0 — Sleeper API discovery spike

Deliverable for §3 of `sleeper-draft-assistant-spec.md`. Everything here was measured against the
real league on 2026-08-11, not inferred from docs. Sleeper's public docs only cover `sport=nfl`;
none of this is documented.

## The three blocking questions

### 1. What `sport` string comes back for an EPL draft?

**`clubsoccer:epl`** — a colon-namespaced string on both `/league/<id>` and `/draft/<id>`.

This was not guessable. Before getting the real league ID I probed `epl`, `soccer`, `fc`,
`football`, `premier_league`, `club_soccer`, `fpl` — all returned empty. Note also that
`GET /state/clubsoccer:epl` returns `null` (that endpoint only knows `nfl`, `nba`, `lcs`, `mlb`),
so **the absence of a `/state` entry says nothing about whether a sport is supported**.

### 2. Does `GET /players/<sport>` return real EPL data?

**Yes.** `GET /players/clubsoccer:epl` → 2.19 MB, **1817 players**, keyed by `player_id`.

This contradicts the spec's assumption that pick `metadata` would be the only identity source. Each
record carries `full_name`, `first_name`, `last_name`, `team_abbr`, `position`, `fantasy_positions`,
`age`, `injury_status`, `competitions`, and more. Position split: 589 M, 561 D, 421 F, **218 GK**.

Consequence: name matching moves from runtime to load time. We resolve the CSV to `player_id`s once
and look picks up by ID during the draft.

Two traps in this data:

- **`search_full_name` is lossy — do not use it.** It renders `Pascal Groß` as `pascalgro` and
  `Martin Ødegaard` as `martindegaard`, dropping ß and Ø rather than folding them. Normalise
  `full_name` yourself.
- Some `full_name` values have **leading whitespace** (`" Savinho"`). Trim before comparing.

### 3. CORS

**Open — no proxy needed.** `api.sleeper.app` returns:

```
access-control-allow-origin: *
access-control-allow-credentials: true
access-control-expose-headers: etag,date
```

The conditional backend in spec §8 is dead scope.

**But the exposed `etag` does not buy conditional requests.** It is readable, yet `If-None-Match`
is not a CORS-safelisted request header, so sending it promotes the GET to a preflighted request —
and Sleeper answers `OPTIONS` with `204` and **no `access-control-allow-headers`**, so the browser
blocks the real request and `fetch` rejects with "Failed to fetch".

Verified directly against `/draft/<id>/picks` from a page: plain GET → `200`; identical GET with
`If-None-Match` → fails. The ETag is therefore only useful compared client-side, to skip a
re-render. The payload is downloaded every poll regardless — it is a few KB, so this costs nothing
that matters.

## League and draft shape

| | |
|---|---|
| League | `FPL FANTASY 2026`, 8 teams, `status: pre_draft`, season 2025 |
| Draft | `type: snake`, **17 rounds**, `reversal_round: 0`, `pick_timer: 60s` |
| Draft settings | `cpu_autopick: 1`, `enforce_position_limits: 1`, `alpha_sort: 0` |
| My roster | username → `user_id` via `/user/<username>` → `owner_id` match → **`roster_id` 2** |

`roster_positions`:

```
F, M, M, M, D, D, D, GK, FM_FLEX, MD_FLEX, FMD_FLEX, BN, BN, BN, BN, BN, BN
```

11 starters + 6 bench = 17, matching the 17 rounds. Flagging as requested in spec §10: **three
distinct flex types**, not one generic FLEX — `FM_FLEX` (F or M), `MD_FLEX` (M or D), `FMD_FLEX`
(any outfield). Slot eligibility has to be modelled properly; a single flex bucket would be wrong.

**`draft_order` is currently `null`** and only 4 of 8 teams have joined, so `slot_to_roster_id` is a
placeholder identity map (`{"1":1,...,"8":8}`). Draft slot is unknowable until the draft starts —
the app must re-read the order on the transition to `drafting` rather than caching it at connect.

## Name matching: measured, not assumed

Ran the full 150-row CSV against the 1817-player dictionary.

- **147/150 matched exactly** on normalised full name, **0 ambiguous**.
- The 3 misses and their fixes:

| CSV | Sleeper | Cause | Fix |
|---|---|---|---|
| `Pascal Gross` | `Pascal Groß` | ß doesn't NFKD-decompose | character fold map |
| `Martin Odegaard` | `Martin Ødegaard` | Ø doesn't NFKD-decompose | character fold map |
| `Savio` | `" Savinho"` | genuine nickname + leading space | alias map + trim |

With `ß→ss, ø→o, æ→ae, ł→l, đ→d, þ→th, ı→i` folding plus a one-entry alias map: **150/150**.

### Team abbreviations differ — never use team as a hard match key

14 players sit on clubs the two sources abbreviate differently:

| CSV | Sleeper | Club |
|---|---|---|
| `NOT` | `NFO` | Nottingham Forest |
| `BRF` | `BRE` | Brentford |

The 15th mismatch is not an abbreviation problem: **Bruno Guimarães is `NEW` in the CSV and `ARS` in
Sleeper** — he transferred since the rankings were published. Sleeper's team data is live, so it
wins for display, and team is only ever a tiebreaker when names collide.

## Two things the spike surfaced that affect scope

1. **No goalkeepers in the rankings.** The CSV is 54 D / 56 M / 40 F. The league requires a starting
   GK, so the engine has no ranked pool for one of the 11 starting slots. It reports GK as an
   unfilled need and says plainly that it has no data — no invented ranks. Sleeper's 218 GKs can be
   listed unranked as a convenience.

2. **The ranked pool never runs dry as a whole — but it does run dry per position.** 17 rounds ×
   8 teams = **136 picks** against 150 ranked players, so at least 14 always survive, and every
   pick spent on an unranked player (a keeper, a differential) leaves *more* ranked players
   standing, not fewer. A pool-wide "endgame" trigger is therefore unreachable and was removed.

   What does happen is positional exhaustion: GK is out of stock from pick one, and a run on
   forwards can empty that position while the board still looks full. So the fallback fires
   per-position (`ENDGAME_POSITION_THRESHOLD`), offering unranked Sleeper players only at the
   positions actually needed and empty.

## Two more things found while building

**The player dictionary is not EPL-only.** It spans **135 clubs worldwide** — Real Madrid, PSG,
Flamengo, MLS sides — and *every* record carries `competitions: ["epl", …]`, so that field can't be
filtered on. Squad size doesn't help either: the biggest squads include Luton, Leicester and
Sheffield United. Nothing in the data marks a club as currently in the Premier League.

League membership is therefore inferred from the clubs represented in the consensus rankings (19 of
20), widened by any club that appears in a real pick. Without this filter the goalkeeper panel
suggests AEK Athens keepers.

For ordering unranked players there is **`search_rank`** (populated for 1041 of 1817): it puts
Haaland at 1 and Palmer at 2, and orders keepers Onana → Pickford → Alisson → Raya. It correlates
only weakly with the consensus rank (r = 0.23) since it measures popularity, not fantasy value —
fine for a list that is explicitly unranked, and far better than alphabetical.

**Chrome throttles hidden tabs.** Measured directly: an empty `setTimeout(…, 1)` chain runs at
~895 ms per tick when `document.hidden` is true, so a backgrounded draft tab polls roughly once a
minute instead of every 6 s. The app now re-polls immediately on `visibilitychange`, but the
practical advice is to keep the tab visible during the draft.

## Still unverified

`/draft/<id>/picks` returns `[]` (the draft hasn't started), so the **pick object shape is the one
thing not confirmed against this league**. The design resolves picks by `player_id` against the
snapshot, with the `metadata` block as fallback and a visible banner for anything that resolves
through neither. Worth confirming against a Sleeper mock EPL draft before draft day.

## Reproducing

```bash
node tools/buildPlayerMap.mjs      # refetches, re-resolves, exits non-zero on any miss
```
