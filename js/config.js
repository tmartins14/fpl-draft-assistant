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
};

export const STORAGE_KEYS = {
  connection: 'fpl.connection',
  marks: 'fpl.marks',
};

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
export const TIER_COUNT = 12;

/** Analyst spread (max-min, sentinels excluded) at or above this is "high variance". */
export const HIGH_VARIANCE_SPREAD = 40;

/** Survival risk: high if fewer than N ranked players sit ahead of them, medium if under N*this. */
export const RISK_MEDIUM_FACTOR = 2.0;

/** Weight applied to a position's need when ranking the shortlist. */
export const NEED_WEIGHT = 0.45;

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
