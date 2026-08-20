/**
 * Every tunable constant lives here. The recommendation engine is a heuristic, not a
 * model — when it feels wrong during the draft, this is the only file to touch.
 */

export const SPORT = 'clubsoccer:epl';
export const API_BASE = 'https://api.sleeper.app/v1';

/** Sleeper's pick timer is 60s, so 6s polling is ~10 checks per pick. */
export const POLL_INTERVAL_MS = 6000;
export const POLL_BACKOFF_MAX_MS = 60000;

/**
 * Connect retries before giving up and showing an error.
 *
 * A single transient failure on draft day should not require noticing a banner and
 * clicking Connect again — the whole point is that it looks after itself.
 */
export const CONNECT_ATTEMPTS = 4;
export const CONNECT_RETRY_MS = 1500;

export const PATHS = {
  rankingsCsv: 'data/Top 150 Consensus Ranks.csv',
  playerMap: 'data/player-map.json',
  playersSnapshot: 'data/players-epl.json',
  localConfig: 'local-config.json',
  targets: 'data/targets.json',
  draftAnalysis: 'content/draft-analysis.json',
};

export const STORAGE_KEYS = {
  connection: 'fpl.connection',
  marks: 'fpl.marks',
  articleFilters: 'fpl.articleFilters',
};

/**
 * "High-disagreement" board filter: top quartile of analyst spread among mentioned players.
 * Computed at runtime from whatever targets.json actually contains, not a fixed number.
 */
export const HIGH_DISAGREEMENT_PERCENTILE = 0.75;

/**
 * An analyst who didn't rank a player writes 200, not a real rank. 130 of the 1350
 * analyst cells are this sentinel. Treating it as a rank would make every
 * partially-ranked player look maximally controversial.
 */
export const UNRANKED_SENTINEL = 200;

/** Analyst column headers, in CSV order. */
export const ANALYST_COLUMNS = ['DG', 'JW', 'TA', 'AR', 'RP', 'DL', 'BB', 'DC', 'OS'];

/**
 * Number of tiers to cut the board into. Boundaries fall at the largest gaps in Agg.
 *
 * A "gap > N x median" rule was tried first and doesn't work on this data: gaps widen
 * steadily down the list, so every threshold either shatters the top into singletons
 * or swallows the tail into one 76-player block. Taking the K biggest gaps sidesteps
 * the scale problem entirely.
 */
export const TIER_COUNT = 16;

/** Analyst spread (max-min, sentinels excluded) at or above this is "high variance". */
export const HIGH_VARIANCE_SPREAD = 40;

/** Survival risk: high if fewer than N ranked players sit ahead of them, medium if under N*this. */
export const RISK_MEDIUM_FACTOR = 2.0;

/** Weight applied to a position's need when ranking the shortlist. */
export const NEED_WEIGHT = 0.45;

/* ---------- market model (js/market.js) ---------- */

/**
 * How much of an opponent's likely pick comes from the observed run rate versus their
 * computed roster need. Needs alone miss a run in progress; run rates alone miss that a
 * team has already filled the position they were running on.
 */
export const MARKET_BLEND = 0.35;

/** How many recent picks count as "what's happening right now". */
export const RUN_WINDOW = 12;

/**
 * Within a position, how sharply the chance of being taken falls off per better player
 * still available. 0.45 means the second-best at a position is ~45% as likely to go as
 * the best — teams overwhelmingly take the top of their board at the position they need.
 */
export const WITHIN_POSITION_DECAY = 0.45;

/* ---------- scoring (js/recommend.js) ---------- */

/**
 * Weight on opportunity cost — how much better this player is than whoever would
 * realistically still be there at my next pick.
 *
 * This is the "balanced" setting: it will reach a few ranks, occasionally a round, when
 * the drop-off at a position is steep. Raise it to reach harder, drop it to 0 to get
 * v1's behaviour of straight best-available-by-need.
 */
export const DROPOFF_WEIGHT = 1.0;

/**
 * Decay constant for turning an aggregate score into value: `exp(-agg / this)`.
 *
 * Linear normalisation was tried first and is wrong on this data — agg runs 1 to 167, so
 * the whole of the top 24 lands between 0.87 and 1.0. A 13% value gap then loses to a 90%
 * need gap, and the engine recommends a tier-2 defender over Bruno Fernandes at pick 1.
 * Value in a draft falls off far faster than that: at 40, the top player scores 0.98 and
 * rank 18 scores 0.64.
 */
export const VALUE_DECAY = 40;

/** Mark multipliers. Star and flag are a thumb on the scale, not an override. */
export const STAR_BOOST = 1.15;
export const FLAG_PENALTY = 0.65;

/* ---------- mark windows ---------- */

/** Must-draft may be recommended at most this many rounds before their expected round. */
export const MUST_EARLY_ROUNDS = 1;

/** Do-not-draft resurfaces if they're this many tiers better than the next player. */
export const NEVER_TIER_GAP = 2;

/** Do-not-draft resurfaces once this many rounds past their expected round. */
export const NEVER_LATE_ROUNDS = 2;

/**
 * Hold GK need at zero until the final pick.
 *
 * 122 goalkeepers sit at the 19 inferred EPL clubs and the league consumes at most 8, so
 * ~114 remain even at the last pick. There is no scarcity argument for spending an
 * earlier one, and an open GK slot otherwise inflates need pressure against real
 * decisions.
 */
export const DEFER_GK = true;

/**
 * Below this many ranked players left *at a position I still need*, the board offers
 * unranked Sleeper players at that position.
 *
 * Deliberately per-position rather than pool-wide: 150 ranked players against 136 total
 * picks means at least 14 always survive, so a whole-pool exhaustion trigger could
 * never fire. Running out at one position is the case that actually happens — GK is
 * out of stock from pick one, and a run on forwards can empty that position long
 * before the board as a whole thins.
 */
export const ENDGAME_POSITION_THRESHOLD = 3;

/**
 * CSV team abbreviations that differ from Sleeper's. Used only as a matching
 * tiebreaker — Sleeper's team is always what gets displayed, since it reflects
 * transfers the CSV predates.
 */
export const TEAM_ALIASES = {
  NOT: 'NFO', // Nottingham Forest
  BRF: 'BRE', // Brentford
};

/** CSV name -> Sleeper name, where the two genuinely disagree rather than differing by accent. */
export const NAME_ALIASES = {
  savio: 'savinho',
};

/**
 * Characters NFKD refuses to decompose. Sleeper's own search_full_name drops these
 * outright (Groß -> "gro"), so normalisation can't lean on it.
 */
export const CHAR_FOLD = {
  'ß': 'ss', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'đ': 'd',
  'ł': 'l', 'ð': 'd', 'þ': 'th', 'ı': 'i', 'ŧ': 't', 'ħ': 'h',
};

/** Which positions each roster slot accepts. */
export const SLOT_ELIGIBILITY = {
  GK: ['GK'],
  D: ['D'],
  M: ['M'],
  F: ['F'],
  FM_FLEX: ['F', 'M'],
  MD_FLEX: ['M', 'D'],
  FMD_FLEX: ['F', 'M', 'D'],
};

export const BENCH_SLOT = 'BN';

/**
 * Re-read the league every N polls to notice a reset.
 *
 * A reset creates a brand new draft, and nothing else in the poll loop would ever see
 * that — the app would keep polling a draft nobody is using. At 6s polls this checks
 * about once a minute, which costs one extra request per minute.
 */
export const LEAGUE_RECHECK_POLLS = 10;

/* ---------- post-draft recap (js/analysis.js) ---------- */

/**
 * How much bench value counts toward a team's grade, relative to starters.
 *
 * Bench players never score for you directly, but depth still matters — injuries and
 * rotation happen over a 38-week season. 0.2 means a great bench can nudge a grade, not
 * carry one; starters still dominate the score.
 */
export const BENCH_WEIGHT = 0.2;

/**
 * Fixed grade curve applied to the league's own 8 teams, best to worst.
 *
 * Deliberately relative rather than an absolute bar: an absolute score cutoff could
 * grade a tightly-matched league as eight B-minuses, which defeats the point — the
 * worst team in *this* league should always read as the worst team, and the best as
 * the best, so the trash-talk-vs-praise split always has real range to work with.
 */
export const GRADE_CURVE = ['A+', 'A', 'B+', 'B', 'C+', 'C', 'D', 'F'];

/** Games in a full EPL season — the projected record is out of this many. */
export const SEASON_GAMES = 38;

/**
 * Steepness of the logistic curve turning a team's strength z-score into a win
 * percentage. There's no fixture list to simulate, so this is a projection for
 * bragging rights, not a forecast: 1.0 keeps the best/worst teams in a believable
 * band (roughly 26-30 wins and 8-12 wins respectively for a typical 8-team spread)
 * rather than flattening everyone toward .500 or blowing out to 38-0.
 */
export const RECORD_STEEPNESS = 1.0;
