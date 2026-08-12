# Sleeper FPL Draft Assistant — Build Spec

## 1. Objective

Live draft tool for an 8-team Sleeper Fantasy Premier League snake draft. It connects
to the real Sleeper draft via their public API, tracks picks as they happen, tracks my
roster construction, and recommends who to draft next based on (a) my team's positional
needs and (b) which available players are unlikely to survive until my next pick.

This replaces the standalone consensus-rankings draft board built earlier (static HTML,
star/flag/drafted/tiers, no live data). That tool's UI patterns (round grouping, tier
dividers, star/flag) are a fine visual reference but this is a fresh build, not a patch.

## 2. Non-goals (explicitly out of scope for v1)

- No writing back to Sleeper (this is read-only against their API — Sleeper's API doesn't
  support writes anyway).
- No live scoring / in-season features. Draft day only.
- No mobile app — responsive web page is enough, used on a laptop during the draft.
- No multi-source rankings aggregation or news/transfer research — that's a separate,
  already-deferred project.

## 3. Required Phase 0: API discovery spike

**Do this before writing any app code.** The public Sleeper docs (docs.sleeper.com)
explicitly state they only document `sport=nfl`, but the Sleeper app now runs Fantasy
Premier League drafts through the same backend. That means the generic endpoints
(`/league/<id>`, `/draft/<id>`, `/draft/<id>/picks`) almost certainly work fine since
they take an ID and return whatever's stored — but two things are unverified and need
to be checked against my actual league before building on top of them:

1. **What `sport` string comes back** on `GET /league/<league_id>` and
   `GET /draft/<draft_id>` for an EPL draft (e.g. `"epl"`, `"soccer"`, `"fc"` — unknown).
2. **Whether `GET /players/<sport>`** (using whatever string comes back from #1) returns
   real EPL player data (names, teams, positions), or whether player identity for EPL
   drafts is only available embedded in the pick objects themselves
   (`/draft/<draft_id>/picks` includes a `metadata` block per pick with name/team/position
   — that may be the only reliable source and could make a separate players-lookup call
   unnecessary).
3. **CORS**: confirm `api.sleeper.app` sends CORS headers permitting direct browser
   `fetch()` calls. If not, a thin backend proxy is needed.

Output of this spike: a short findings note (can be a comment block or README section)
confirming the actual shapes of these three responses, using my real league ID and draft
ID (I'll provide these). Everything below assumes the spike confirms the happy path;
adjust the data-fetching layer if it doesn't.

## 4. Inputs I'll provide

- Sleeper league ID
- Sleeper draft ID (or derive it from the league via `GET /league/<id>/drafts`)
- My Sleeper `user_id` (or username, resolved via `GET /user/<username>`)
- The consensus rankings CSV (Top 150, The Draft Society) — same one used in the
  existing draft board tool. Treat as the rankings source of truth; it includes an
  aggregate rank/score per player plus per-analyst individual ranks (9 analyst columns).

## 5. Data sources & sync strategy

### 5.1 Sleeper API (read-only, no auth needed for public GET endpoints)

- `GET /league/<league_id>` — confirms `sport`, `status`, `roster_positions` (this
  defines starting-lineup requirements per position — pull this dynamically, don't
  hardcode it, since it defines "need").
- `GET /league/<league_id>/users` — maps `user_id` → display name/team name.
- `GET /league/<league_id>/rosters` — maps `roster_id` → `owner_id` (user_id). Needed to
  find *my* `roster_id`.
- `GET /draft/<draft_id>` — draft settings, `draft_order` (user_id → slot), `slot_to_roster_id`.
- `GET /draft/<draft_id>/picks` — **poll this on an interval (e.g. every 5–8 seconds)
  during an active draft.** Each pick includes `pick_no`, `roster_id`, `player_id`, and a
  `metadata` object with name/team/position — this is the ground truth for "who has been
  drafted, by whom, in what order." Prefer this over manually recomputing snake order,
  since it reflects reality even if there are quirks (paused picks, autopicks, etc).

### 5.2 Consensus CSV

- Source of player pool, aggregate rank, and per-analyst rank spread.
- Static for the draft (doesn't change mid-draft).

### 5.3 Player identity matching (Sleeper pick ↔ CSV row)

Sleeper's pick `metadata` gives name/team/position as strings, not IDs that line up with
the CSV. Build a normalization + fuzzy-match step:

- Normalize both sides: lowercase, strip diacritics (Bruno Guimarães → Bruno Guimaraes),
  strip punctuation, collapse whitespace.
- Match on normalized full name first; fall back to normalized last name + team if no
  exact match (handles single-name players like "Rayan" or "Estevao" in the CSV, and
  handles cases where Sleeper uses a different name format).
- Log any pick that fails to match a CSV row instead of silently dropping it — surface
  it in the UI so I know a drafted player isn't reflected in "available" counts.

## 6. Functional requirements

### 6.1 Connect & sync

- Enter league ID / draft ID once; app resolves draft settings, my roster_id, and starts
  polling picks.
- Show connection/poll status (last synced, next poll in Xs) so I know if it's stale.
- Handle the draft not having started yet (`status: pre_draft`) and completed drafts
  (`status: complete`) gracefully — don't just crash or show an empty board.

### 6.2 Live pick tracking

- As picks come in, mark the matching CSV player as drafted (reuse the drafted/grayed-out
  treatment from the existing tool) and attribute it to a team name.
- Show current pick number, whose turn it is (by team name, not just slot number), and
  picks-until-my-turn — same snake math as the existing tool, but now driven by real
  `pick_no` from the API instead of a manual stepper.

### 6.3 My roster tracking

- Filter picks by my `roster_id` to build my current roster.
- Compare against `roster_positions` from league settings to compute remaining starting
  slots needed per position (e.g. "need 1 more MID, 2 more DEF, bench slots open").
- Display this plainly — it's the direct input to the recommendation engine, so it
  should be visible, not just used internally.

### 6.4 Recommendation engine (v1 heuristic — see §7 for detail)

- Given current draft state, surface:
  1. **Best player available overall** (by consensus rank, excluding drafted).
  2. **Best player available per position of need.**
  3. **"Won't survive to your next pick" alert list** — starred/high-value players
     likely to be gone before I pick again.
- Recommendations update automatically as picks come in — no manual refresh needed.

### 6.5 Carry over from existing tool

- Star (like) / flag (avoid) marking, mutually exclusive, persisted.
- Tier dividers computed from aggregate-rank gaps (same method as before — tune
  threshold if it feels off with live use).
- Position filter + search.
- Round grouping for browsing, independent of the live pick feed.

## 7. Recommendation engine detail

This is a heuristic system, not a model — keep it inspectable and tunable, not a black
box. Two inputs combine into a ranked shortlist:

**A. Need score per position.** From §6.3: how many starting slots remain unfilled at
each position, weighted higher as bench spots fill up (a position with 0 filled and 2
required is more urgent than one with 1 of 2 filled).

**B. Survival risk per available player.** For a player ranked `R` (consensus agg rank),
with `N` = picks remaining until my next turn:

- If `R` is within the next `N` picks' worth of remaining demand (i.e. fewer than `N`
  undrafted players are ranked ahead of them), they're at real risk of being gone —
  flag as high risk.
- Use the per-analyst rank spread already in the CSV (max − min across the 9 analyst
  columns) as a secondary signal: a player with wide analyst disagreement is harder to
  predict — could go earlier than consensus (if any one team weights that analyst
  heavily) or later. Surface this as a "confidence" qualifier on the risk flag rather
  than folding it silently into one number — e.g. "high risk, high variance" vs. "high
  risk, analysts agree."
- This is intentionally simple for v1: no opponent-modeling, no learning from this
  league's actual draft tendencies. If it's noticeably wrong in practice, that's a v2
  problem, not a v1 blocker.

**Combine A and B into the shortlist:** rank available players by need-weighted value,
and separately call out anyone starred who's flagged high-risk — that's the actionable
"don't let this one slip" signal, which is the main thing a recommendation engine adds
over just re-sorting a static list.

## 8. Architecture recommendation

- Single-page web app, client-side rendering, consistent with the existing tool's
  approach — no need for a database, this is a single draft-day session.
- If the Phase 0 spike shows CORS blocks direct browser calls to `api.sleeper.app`, add
  a minimal backend (thin proxy, e.g. a small Node/Express or Python endpoint) that
  just forwards the GET requests — don't build more backend than that.
- State (my star/flag marks, connection settings) persisted client-side (localStorage or
  equivalent) since this is single-user, single-device.

## 9. Milestones

1. **Spike (§3)** — confirm API shapes against my real league/draft ID. Blocking.
2. **Connect + live pick sync** — enter league/draft ID, see real picks populate the
   drafted state as they happen. No recommendations yet.
3. **My roster + need tracking** — resolve my roster_id, show filled/remaining slots.
4. **Recommendation engine v1** — best available, best-by-position, at-risk alerts.
5. **Polish** — carry over tiers/star/flag/search/filter UI from the existing tool,
   clean up the live-sync status indicators.

Each milestone should be independently demoable — I want to be able to test pick-syncing
against a real (or practice) Sleeper draft before the recommendation logic is built on
top of it.

## 10. Open questions for me to answer before/during build

- League ID / draft ID / my Sleeper username — I'll provide.
- Exact `roster_positions` for my league (Phase 0 will pull this, but flag anything that
  looks unusual so I can confirm it matches Fantrax-style scoring as expected).
- Poll interval — 5–8s suggested, tell me if that feels too chatty or too slow once it's
  running against a real draft.
