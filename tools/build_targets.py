#!/usr/bin/env python3
"""
Build data/targets.json: neutral article-mention data joined to the consensus rankings.

This is a pure extraction pass — it never decides whether a player is good or bad. It only
records who each pasted article named, what it said about them (the sentence/line the name
appeared in), and two factual flags: whether they're also named in the transfers roundup
(stale_risk — most articles predate that window closing) and whether they're named in both a
positive-tinted and a negative-tinted article (conflict). Star/flag verdicts stay entirely with
the person reading the board.

No network access. Everything comes from local files:
  - data/Top 150 Consensus Ranks.csv   the canonical player list (join key: "<rank>: <name>")
  - content/<stem>.md                  one raw pasted article per stem
  - content/<stem>.summary.md          hand-authored companion (title + bullets); read only,
                                        never generated here
  - aliases.json                       hand-maintained {mention string -> canonical-ish name},
                                        read only

Run: python3 tools/build_targets.py   (re-run whenever content/ or aliases.json changes)
"""

import csv
import glob
import json
import os
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_PATH = os.path.join(ROOT, 'data', 'Top 150 Consensus Ranks.csv')
CONTENT_DIR = os.path.join(ROOT, 'content')
ALIASES_PATH = os.path.join(ROOT, 'aliases.json')
OUTPUT_PATH = os.path.join(ROOT, 'data', 'targets.json')

ANALYST_COLUMNS = ['DG', 'JW', 'TA', 'AR', 'RP', 'DL', 'BB', 'DC', 'OS']
# An analyst who didn't rank a player writes 200, not a real rank — same convention as
# js/config.js UNRANKED_SENTINEL.
UNRANKED_SENTINEL = 200

# Characters unicodedata.normalize('NFKD', ...) refuses to decompose. A Python port of
# js/config.js CHAR_FOLD — the two tables are independent (separate stdlib script, no
# cross-language import) and must be kept in sync by hand if either grows.
CHAR_FOLD = {
    'ß': 'ss', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'đ': 'd',
    'ł': 'l', 'ð': 'd', 'þ': 'th', 'ı': 'i', 'ŧ': 't', 'ħ': 'h',
}

# stem -> (bucket, tint). team-* is handled separately since it's a wildcard.
BUCKETS = {
    'sleepers': ('sleeper', 'positive'),
    'ride-or-die': ('target', 'positive'),
    'undervalued': ('undervalued', 'positive'),
    'diamonds': ('undervalued', 'positive'),
    'values': ('undervalued', 'positive'),
    'do-not-draft': ('avoid', 'negative'),
    'overvalued': ('overvalued', 'negative'),
    'worsened': ('avoid', 'negative'),
    'love-but-cant-draft': ('avoid', 'negative'),
    'transfers': ('transfer', 'neutral'),
}

# Every bucketed stem except transfers: each of these is a sequence of short write-ups, one
# per "topic player" ("GK: Jack Butland", "Amad Diallo - (MUN, MID)", "Round 1: Rayan Cherki,
# MCI, Midfielder", ...). Mentions here are extracted per write-up (see extract_topic_sections)
# rather than by scanning the whole file, so a name-check inside someone else's write-up (Bruno
# Fernandes referenced in Youri Tielemans' do-not-draft entry) doesn't tag Bruno as a do-not-draft
# himself. team-*.md and transfers.md are different in kind — every player named in a team
# preview or the transfer roundup really is relevant to it — so those keep whole-file scanning.
TOPIC_LIST_STEMS = {stem for stem in BUCKETS if stem != 'transfers'}

# Longest name we'll ever try to match as one phrase (in normalized tokens). The real max
# across the 150 CSV names + aliases is smaller; this is just a safety cap.
MAX_NGRAM = 4

# Cap on the joined mention text per (player, article) pair.
NOTE_CHAR_LIMIT = 300

# Words that pass the "capitalized token" heuristic but are never player names — either
# ordinary vocabulary or boilerplate specific to how these articles are formatted (every one
# carries a "Writer: Draft Genie" byline, a "Prospects:"/"ADP:" label block, a month name, ...).
# This list is deliberately not exhaustive: unmatched_mentions is a feedback loop for growing
# aliases.json, not a promise of zero noise.
STOPWORDS = {
    'the', 'a', 'an', 'this', 'that', 'these', 'those', 'he', 'his', 'him', 'she', 'her',
    'they', 'their', 'them', 'it', 'its', 'if', 'you', 'your', 'we', 'our', 'i', 'my',
    'and', 'but', 'or', 'so', 'because', 'when', 'while', 'as', 'to', 'for', 'in', 'on',
    'at', 'by', 'with', 'from', 'of', 'is', 'was', 'are', 'were', 'be', 'been', 'being',
    'has', 'have', 'had', 'will', 'would', 'could', 'should', 'can', 'may', 'might',
    'not', 'no', 'yes', 'do', 'does', 'did', 'here', 'there', 'what', 'who', 'which',
    'gk', 'def', 'mid', 'fwd', 'adp', 'team', 'prospects', 'recommended', 'round', 'draft',
    'genie', 'writer', 'last', 'next', 'season', 'year', 'week', 'gameweek', 'gw', 'fpl', 'epl',
    'min', 'read', 'check', 'out', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug',
    'sep', 'oct', 'nov', 'dec',
}

WORD_RE = re.compile(r"[A-Za-z][A-Za-z'\-]*")
CHUNK_SPLIT_RE = re.compile(r'(?<=[.!?])\s+|\r?\n+')

# Structured-field lines within a write-up ("Team: Hull City", "ADP: 275", "Prospects: ...") —
# never a new write-up's heading, whichever write-up is currently open just keeps accumulating.
# Checked as "appears in the first 40 chars", not a strict prefix, so "**CHAMPIONSHIP** 25/26
# Points: 460" (worsened.md's Championship-stats variant) still matches.
FIELD_LABEL_PREFIXES = (
    'writer:', 'team:', 'position:', 'pos:', 'adp:', 'community adp:', 'consensus rank:',
    'projected stats:', 'recommended round to draft:', 'recommended draft pick:',
    'estimated draft pick:', 'draft pick value:', 'where to target', 'prospects:', 'analysis:',
    'alarm level:', '25/26 points', 'championship 25/26 points',
)

# (pattern, allow_last_name) — tried in order against each chunk to detect the start of a new
# write-up and capture its topic player's name (group 1). allow_last_name governs whether a
# bare surname ("Kudus") is accepted for that pattern: safe when the name carries a team/position
# annotation (real writer bylines never look like "Kudus (MID - Spurs)"), not safe for a bare
# name alone on a line (see BARE_NAME_PATTERN below, and its comment).
HEADING_PATTERNS = [
    (re.compile(r'^Round\s+\d+:\s*(.+?),'), True),                                   # values.md
    (re.compile(r'^(.{1,40}?)\s*\|'), True),                                         # overvalued/love-but-cant-draft/undervalued.md
    (re.compile(r'^(.{1,40}?)\s*-\s*\([A-Z]+,\s*[A-Z]+\)\s*$'), True),               # do-not-draft.md
    (re.compile(r'^(.{1,40}?)\s*\([A-Z]+\s*-\s*[A-Za-z ]+\)\s*$'), True),            # ride-or-die.md
    (re.compile(r'^(.{1,40}?)\s*\([A-Z]+\)\s*-\s*[A-Za-z]+\s*$'), True),             # diamonds.md honourable mentions
    (re.compile(r'^(.{1,40}?)\s*\([A-Z]+,\s*[A-Z]+\)\s*:\s*.*$'), True),             # overvalued.md honorable mentions
    (re.compile(r'^(?:GK|DEF|MID|FWD|F|M|D):\s*(.+)$'), True),                       # sleepers.md
    (re.compile(r'^([A-Za-zÀ-ÿ][^|():]{1,39}):\s*\S'), False),                       # undervalued.md honorable mentions ("Name: text")
]

# A bare "Firstname Lastname" line with no team/position annotation at all (worsened.md,
# diamonds.md's primary entries). allow_last_name is deliberately False when resolving these —
# every one of these files also has short standalone byline lines ("Ryan Barnes", "Joe Williams",
# "Ole Scruffy") that have the same shape; requiring a full-name match means those correctly fail
# to resolve (there's no such player) rather than a stray last-name collision misattributing a
# write-up to the wrong topic player.
BARE_NAME_PATTERN = re.compile(r"^[A-ZÀ-ÖØ-Þ][^\s|(),:]*(?:\s+[A-ZÀ-ÖØ-Þ][^\s|(),:]*){1,3}$")


def fold(text):
    folded = text.casefold()
    return ''.join(CHAR_FOLD.get(ch, ch) for ch in folded)


def normalize_name(value):
    """casefold + fold the un-decomposable chars + strip NFKD diacritics + strip punctuation."""
    if not value:
        return ''
    folded = fold(value)
    folded = unicodedata.normalize('NFKD', folded)
    folded = ''.join(ch for ch in folded if not unicodedata.combining(ch))
    folded = re.sub(r"[^a-z0-9 ]", '', folded)
    folded = re.sub(r'\s+', ' ', folded).strip()
    return folded


def parse_csv():
    """Read the consensus CSV. rank+name is combined as "1: Salah" — split on ": ", maxsplit 1."""
    with open(CSV_PATH, encoding='utf-8-sig', newline='') as f:
        reader = csv.reader(f)
        next(reader, None)  # header
        players = []
        for row in reader:
            if not row or not row[0].strip():
                continue
            rank_str, name = row[0].split(': ', 1)
            analyst_cells = row[3:3 + len(ANALYST_COLUMNS)]
            analyst_ranks = []
            for cell in analyst_cells:
                cell = cell.strip()
                if not cell:
                    continue
                value = int(float(cell))
                if value != UNRANKED_SENTINEL:
                    analyst_ranks.append(value)
            spread = max(analyst_ranks) - min(analyst_ranks) if len(analyst_ranks) >= 2 else None
            players.append({
                'rank': int(rank_str.strip()),
                'name': name.strip(),
                'spread': spread,
            })
    return players


def build_indices(players):
    """Normalized full-name index (every player) and last-name index (unambiguous ones only)."""
    full_index = {}
    last_name_hits = defaultdict(list)
    for p in players:
        full_index[normalize_name(p['name'])] = p['name']
        tokens = p['name'].split()
        if tokens:
            last_name_hits[normalize_name(tokens[-1])].append(p['name'])
    last_index = {key: names[0] for key, names in last_name_hits.items() if len(names) == 1}
    return full_index, last_index


def load_aliases(full_index, last_index):
    """
    aliases.json values are informal ("AMN": "Alexander-Arnold", "Odegaard": "Ødegaard") — not
    literal canonical names — so each value is resolved through the same full-name-then-
    unambiguous-last-name lookup used for prose mentions, not matched as a literal string.
    """
    resolved = {}
    if not os.path.exists(ALIASES_PATH):
        return resolved
    with open(ALIASES_PATH, encoding='utf-8') as f:
        raw = json.load(f)
    for alias_key, alias_value in raw.items():
        value_key = normalize_name(alias_value)
        canonical = full_index.get(value_key)
        if canonical is None:
            value_tokens = alias_value.split()
            if value_tokens:
                canonical = last_index.get(normalize_name(value_tokens[-1]))
        if canonical is None:
            print(f'warning: alias "{alias_key}" -> "{alias_value}" did not resolve to any of '
                  f'the 150 — skipped', file=sys.stderr)
            continue
        resolved[normalize_name(alias_key)] = canonical
    return resolved


def bucket_tint(stem):
    if stem in BUCKETS:
        return BUCKETS[stem]
    if stem.startswith('team-'):
        return ('team', 'neutral')
    return None


def prettify(stem):
    return stem.replace('-', ' ').replace('_', ' ').title()


def read_summary(stem):
    """Returns (title, bullets, has_summary). Never generates a summary — reads only."""
    path = os.path.join(CONTENT_DIR, f'{stem}.summary.md')
    if not os.path.exists(path):
        return None, [], False
    with open(path, encoding='utf-8') as f:
        lines = f.read().splitlines()
    title = None
    bullets = []
    for line in lines:
        stripped = line.strip()
        if title is None and stripped.startswith('# '):
            title = stripped[2:].strip()
        elif stripped.startswith('- '):
            bullets.append(stripped[2:].strip())
    return title, bullets, True


def split_chunks(text):
    """Line breaks AND sentence punctuation — covers both label lines ("GK: Jack Butland")
    and prose paragraphs."""
    return [c.strip() for c in CHUNK_SPLIT_RE.split(text) if c.strip()]


def tokenize(chunk):
    """Raw tokens and their normalized form, index-aligned (needed for the unmatched heuristic,
    which looks at the raw casing/position, not the normalized form)."""
    raw = WORD_RE.findall(chunk)
    return raw, [normalize_name(t) for t in raw]


def looks_like_name(token):
    return (
        len(token) >= 3
        and token[0].isupper()
        and re.match(r"^[A-Za-z'\-]+$", token)
        and token.lower() not in STOPWORDS
    )


def scan_chunk(chunk, phrase_index, last_index, max_ngram):
    """
    Slide a window (longest first) over the chunk's normalized tokens, checking full-name/alias
    phrases and, for single tokens, unambiguous last names. Returns the set of canonical names
    hit and the list of raw tokens that looked like a name but matched nothing.
    """
    raw, norm = tokenize(chunk)
    hits = set()
    unmatched = []
    n = len(norm)
    i = 0
    while i < n:
        matched = False
        for size in range(min(max_ngram, n - i), 0, -1):
            phrase = ' '.join(norm[i:i + size])
            if not phrase:
                continue
            canonical = phrase_index.get(phrase)
            if canonical is None and size == 1:
                canonical = last_index.get(phrase)
            if canonical:
                hits.add(canonical)
                i += size
                matched = True
                break
        if not matched:
            if i > 0 and looks_like_name(raw[i]):
                unmatched.append(raw[i])
            i += 1
    return hits, unmatched


def resolve_heading_name(name, phrase_index, last_index, allow_last_name):
    canonical = phrase_index.get(normalize_name(name))
    if canonical is None and allow_last_name:
        tokens = name.split()
        if tokens:
            canonical = last_index.get(normalize_name(tokens[-1]))
    return canonical


def extract_topic_sections(raw_text, phrase_index, last_index):
    """
    Walk a "list" article (sleepers, do-not-draft, ride-or-die, ...) chunk by chunk, detecting
    each write-up's heading and attributing all of *that write-up's* text to its one topic
    player — never to anyone else merely name-checked inside it.

    A chunk that looks heading-shaped (matches one of HEADING_PATTERNS or BARE_NAME_PATTERN)
    but doesn't resolve to one of the 150 — a writer byline, a non-player section like "All
    Aston Villa Assets", an "Honorable Mentions" divider — closes out whatever write-up was open
    rather than folding into it. That trades a little under-counting (an unresolved write-up's
    text goes unattributed) for avoiding the opposite, worse failure: misattributing it to
    whoever the previous write-up happened to be about.

    Returns {canonical_name: [chunk, ...]}.
    """
    sections = defaultdict(list)
    current = None
    for chunk in split_chunks(raw_text):
        if any(label in chunk.lower()[:40] for label in FIELD_LABEL_PREFIXES):
            if current:
                sections[current].append(chunk)
            continue

        heading_shaped = False
        resolved = None
        for pattern, allow_last_name in HEADING_PATTERNS:
            m = pattern.match(chunk)
            if m:
                heading_shaped = True
                resolved = resolve_heading_name(m.group(1).strip(), phrase_index, last_index, allow_last_name)
                break
        if not heading_shaped:
            m = BARE_NAME_PATTERN.match(chunk)
            if m:
                heading_shaped = True
                resolved = resolve_heading_name(chunk, phrase_index, last_index, False)

        if heading_shaped:
            current = resolved
            if resolved:
                sections[resolved].append(chunk)
            continue

        if current:
            sections[current].append(chunk)

    return sections


def main():
    players = parse_csv()
    full_index, last_index = build_indices(players)
    alias_index = load_aliases(full_index, last_index)

    phrase_index = dict(full_index)
    phrase_index.update(alias_index)
    max_ngram = min(MAX_NGRAM, max((len(k.split()) for k in phrase_index), default=1))

    article_paths = sorted(
        p for p in glob.glob(os.path.join(CONTENT_DIR, '*.md'))
        if not p.endswith('.summary.md')
    )

    articles = []
    # (canonical, article_id) -> [chunk text, ...], in encounter order
    chunk_texts = defaultdict(list)
    unmatched_counter = Counter()
    unmatched_sources = defaultdict(set)
    summaries_found = 0

    for path in article_paths:
        stem = os.path.splitext(os.path.basename(path))[0]
        bt = bucket_tint(stem)
        if bt is None:
            print(f'warning: "{stem}.md" does not match any known stem — skipped', file=sys.stderr)
            continue
        bucket, tint = bt

        with open(path, encoding='utf-8') as f:
            raw_text = f.read()

        title, bullets, has_summary = read_summary(stem)
        if has_summary:
            summaries_found += 1
        if title is None:
            title = prettify(stem)

        mentioned_here = set()
        if stem in TOPIC_LIST_STEMS:
            # One mention max per write-up, attributed solely to that write-up's topic player —
            # see extract_topic_sections. Other chunks still feed the unmatched-token feedback
            # loop; they just don't get to claim a canonical-name hit for this article.
            for canonical, chunks in extract_topic_sections(raw_text, phrase_index, last_index).items():
                chunk_texts[(canonical, stem)].extend(chunks)
                mentioned_here.add(canonical)
            for chunk in split_chunks(raw_text):
                _, unmatched = scan_chunk(chunk, phrase_index, last_index, max_ngram)
                for token in unmatched:
                    unmatched_counter[token] += 1
                    unmatched_sources[token].add(os.path.basename(path))
        else:
            for chunk in split_chunks(raw_text):
                hits, unmatched = scan_chunk(chunk, phrase_index, last_index, max_ngram)
                for canonical in hits:
                    chunk_texts[(canonical, stem)].append(chunk)
                mentioned_here |= hits
                for token in unmatched:
                    unmatched_counter[token] += 1
                    unmatched_sources[token].add(os.path.basename(path))

        articles.append({
            'id': stem,
            'title': title,
            'bucket': bucket,
            'tint': tint,
            'summary': bullets,
            'has_summary': has_summary,
            'mentions': sorted(mentioned_here),
        })

    tint_by_article = {a['id']: a['tint'] for a in articles}
    bucket_by_article = {a['id']: a['bucket'] for a in articles}
    spread_by_name = {p['name']: p['spread'] for p in players}

    pairs_by_player = defaultdict(list)
    for (canonical, article_id) in chunk_texts:
        pairs_by_player[canonical].append(article_id)

    players_out = {}
    for canonical, article_ids in pairs_by_player.items():
        mentions = []
        for article_id in sorted(article_ids):
            joined = ' '.join(chunk_texts[(canonical, article_id)]).strip()
            if len(joined) > NOTE_CHAR_LIMIT:
                joined = joined[:NOTE_CHAR_LIMIT].rstrip() + '…'
            mentions.append({
                'article_id': article_id,
                'bucket': bucket_by_article[article_id],
                'tint': tint_by_article[article_id],
                'source': f'{article_id}.md',
                'text': joined,
            })

        has_transfer_mention = any(m['article_id'] == 'transfers' for m in mentions)
        other_mentions = [m for m in mentions if m['article_id'] != 'transfers']
        stale_risk = has_transfer_mention and len(other_mentions) > 0
        transfer_note = next(
            (m['text'] for m in mentions if m['article_id'] == 'transfers'), None,
        ) if stale_risk else None

        tints_present = {m['tint'] for m in mentions}
        conflict = 'positive' in tints_present and 'negative' in tints_present

        players_out[canonical] = {
            'mention_count': len(mentions),
            'spread': spread_by_name.get(canonical),
            'stale_risk': stale_risk,
            'conflict': conflict,
            'transfer_note': transfer_note,
            'mentions': mentions,
        }

    unmatched_mentions = [
        {'token': token, 'count': count, 'sources': sorted(unmatched_sources[token])}
        for token, count in sorted(unmatched_counter.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    output = {
        'generated': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
        'articles': articles,
        'players': players_out,
        'unmatched_mentions': unmatched_mentions,
    }

    with open(OUTPUT_PATH, 'w', encoding='utf-8') as f:
        json.dump(output, f, indent=2, ensure_ascii=False)
        f.write('\n')

    stale_count = sum(1 for v in players_out.values() if v['stale_risk'])
    conflict_count = sum(1 for v in players_out.values() if v['conflict'])
    print(f'{len(articles)} articles parsed ({summaries_found} had summaries)')
    print(f'{len(players_out)} players mentioned')
    print(f'{stale_count} stale-risk, {conflict_count} conflict')
    print(f'{len(unmatched_mentions)} unmatched tokens')
    print(f'wrote {os.path.relpath(OUTPUT_PATH, ROOT)}')


if __name__ == '__main__':
    main()
