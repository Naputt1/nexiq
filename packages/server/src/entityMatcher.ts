/**
 * Entity name matcher for the `find_entity` discovery tool.
 *
 * Resolves the identity of an entity whose TYPE is known but whose exact NAME
 * is not ("the sidebar component", "the hook that stores the theme") by
 * ranking candidate entities across match tiers.
 *
 * Zero dependencies, deterministic, no I/O.
 */

export interface EntityCandidate {
  id: string;
  kind: string;
  name: string;
  displayName?: string;
  packageName: string;
  filePath: string;
  line?: number;
  column?: number;
  isExported: boolean;
  exportNames: string[];
}

export type MatchTier =
  | "exact"
  | "case-insensitive"
  | "normalized"
  | "substring"
  | "token"
  | "levenshtein"
  | "recall";

export interface RankOptions {
  /**
   * Maximum normalized Levenshtein distance for the "levenshtein" tier.
   * Default: compound headroom — per candidate name, `max(2, floor(len/5))`
   * capped at 3, so long garbled compounds ("skelton loader" ->
   * SkeletonLoader) still match while short names keep the tight bound of 2.
   */
  maxLevenshtein?: number;
  /** Maximum number of ranked candidates returned. Default 25. */
  limit?: number;
  /**
   * Enable the "recall" tier: candidates that match no higher tier score by
   * the fraction of informative (non-stopword) query tokens their normalized
   * name contains. Used by searchEntities' recall fallback for descriptive
   * queries; off by default so plain tiered ranking stays strict.
   */
  recall?: boolean;
}

export interface RankedEntityCandidate extends EntityCandidate {
  matchTier: MatchTier;
  score: number;
}

const TIER_ORDER: MatchTier[] = [
  "exact",
  "case-insensitive",
  "normalized",
  "substring",
  "token",
  "levenshtein",
  "recall",
];

/** Base score per tier; all tiers are sorted by tier first, so these only
 * need to order tiers, not stay clear of each other across tiers. */
const TIER_BASE_SCORE: Record<MatchTier, number> = {
  exact: 100,
  "case-insensitive": 96,
  normalized: 92,
  substring: 80,
  token: 70,
  levenshtein: 60,
  recall: 50,
};

/**
 * Score formula (deterministic, 0-100 float):
 *
 *   exact            = 100                                     (no decay possible)
 *   case-insensitive = 96
 *   normalized       = 92 - 0.5 * min(4, |len(qNorm) - len(matched)|)
 *   substring        = 80 - 1.5 * extraChars
 *                      (extraChars = len(nameNorm) - len(qNorm), the characters
 *                      the query does not account for; favors shorter names)
 *   token            = 70 - 1.0 * max(0, nameTokenChars - queryTokenChars)
 *                      (unmatched-by-the-query boundary characters)
 *   levenshtein      = 60 - 8 * normalizedDistance
 *   recall           = 50 * presentFraction + 5 * inQueryOrder
 *                      (presentFraction = informative tokens found in the
 *                      normalized name / all informative tokens; inQueryOrder
 *                      = the present tokens appear in the name in query order)
 *
 * Every score is clamped to [0, 100]. Tests assert ordering, not the exact
 * numbers.
 */
function scoreFor(tier: MatchTier, decayChars: number, distance = 0): number {
  let score: number;
  switch (tier) {
    case "exact":
      score = TIER_BASE_SCORE.exact;
      break;
    case "case-insensitive":
      score = TIER_BASE_SCORE["case-insensitive"];
      break;
    case "normalized":
      score = TIER_BASE_SCORE.normalized - 0.5 * Math.min(4, Math.max(0, decayChars));
      break;
    case "substring":
      score = TIER_BASE_SCORE.substring - 1.5 * Math.max(0, decayChars);
      break;
    case "token":
      score = TIER_BASE_SCORE.token - 1.0 * Math.max(0, decayChars);
      break;
    case "levenshtein":
      score = TIER_BASE_SCORE.levenshtein - 8 * distance;
      break;
    case "recall":
      // Recall scores are computed by recallMatchScore (fraction of
      // informative tokens + in-query-order bonus) and passed straight
      // through; this case only keeps the switch exhaustive and the clamp.
      score = TIER_BASE_SCORE.recall;
      break;
  }
  return Math.max(0, Math.min(100, score));
}

const isUpper = (ch: string) => ch >= "A" && ch <= "Z";
const isLower = (ch: string) => ch >= "a" && ch <= "z";
const isDigit = (ch: string) => ch >= "0" && ch <= "9";
const isAlnum = (ch: string) => isUpper(ch) || isLower(ch) || isDigit(ch);

/**
 * Split a name into lowercase boundary tokens: camelCase humps, kebab-case,
 * snake_case and whitespace separators all count as boundaries. Consecutive
 * capitals split before the last capital when it starts a new word
 * ("HTMLParser" -> ["html", "parser"]).
 */
export function splitBoundaryTokens(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const prev = i > 0 ? value[i - 1]! : "";
    const next = i + 1 < value.length ? value[i + 1]! : "";
    const atBoundary =
      !isAlnum(ch) ||
      (isUpper(ch) && isLower(prev)) ||
      (isUpper(ch) && isUpper(prev) && (isLower(next) || isDigit(next)));
    if (atBoundary && current) {
      tokens.push(current.toLowerCase());
      current = "";
    }
    if (isAlnum(ch)) {
      current += ch;
    }
  }
  if (current) {
    tokens.push(current.toLowerCase());
  }
  return tokens;
}

/**
 * Collapse camelCase, kebab-case, snake_case and case into one lowercase
 * string: "SideBar", "side-bar", "side_bar" and "sidebar" all normalize to
 * "sidebar".
 */
export function normalizeEntityName(name: string): string {
  return splitBoundaryTokens(name).join("");
}

/** Query tokens: split on any non-alphanumeric boundary. */
function splitQueryTokens(query: string): string[] {
  return splitBoundaryTokens(query).filter((t) => t.length > 0);
}

/**
 * Stopwords dropped before the "recall" tier counts informative query tokens.
 *
 * These are the filler and type-describing words of free-form queries ("the
 * sidebar component", "the hook that stores the theme"): articles, the
 * relative-clause verb "stores", and the kind words whose filtering belongs
 * to the caller's `kinds` option, not to name matching. Also listed: generic
 * placeholders ("thing", "page", "util(s)", "my") that describe no identity.
 * Kept deliberately short and lowercase-boundary-token shaped; tokens of 2 or
 * fewer characters are dropped separately. No stemming: "pages" is not
 * "page", so a plural slips through as its own informative token.
 */
export const RECALL_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "a",
  "an",
  "that",
  "stores",
  "component",
  "hook",
  "function",
  "class",
  "variable",
  "thing",
  "page",
  "util",
  "utilities",
  "my",
]);

/**
 * The query tokens the recall tier may match on: boundary tokens minus
 * stopwords and anything 2 characters or shorter, deduplicated in query
 * order. Shared by the matcher (recall scoring) and searchEntities (recall
 * prefilter) so both agree on what is informative.
 */
export function informativeQueryTokens(query: string): string[] {
  const seen = new Set<string>();
  for (const token of splitQueryTokens(query)) {
    if (token.length <= 2) continue;
    if (RECALL_STOPWORDS.has(token)) continue;
    seen.add(token);
  }
  return [...seen];
}

/**
 * Recall-tier scoring: how many informative tokens the normalized name
 * contains, plus a bonus when they appear in the name in query order
 * (greedy left-to-right check over the present tokens). Returns -1 when no
 * informative token is present (not a recall match).
 */
function recallMatchScore(
  informative: string[],
  nameNorm: string,
): number {
  if (informative.length === 0) return -1;
  const present = informative.filter((token) => nameNorm.includes(token));
  if (present.length === 0) return -1;
  let inOrder = true;
  let at = -1;
  for (const token of present) {
    const found = nameNorm.indexOf(token, at + 1);
    if (found === -1) {
      inOrder = false;
      break;
    }
    at = found;
  }
  return TIER_BASE_SCORE.recall * (present.length / informative.length) + (inOrder ? 5 : 0);
}

/**
 * Levenshtein bound for the tier, per candidate: short names keep the tight
 * default of 2, long names earn headroom (3 from a normalized length of 15)
 * so garbled compound queries ("skelton loader" -> SkeletonLoader) still
 * match while low-quality distance-3 noise stays rare and heavily decayed
 * (60 - 8 * 3 = 36).
 *
 * Known limit: a distance-3 bound can never admit a match whose length gap
 * alone exceeds 3 — "userstngs" (9) vs "userssettings" (13) has compound
 * distance 4 and stays unmatched; rescuing it needs a distance-4 tier.
 */
function levenshteinBoundFor(nameNormLength: number): number {
  return Math.min(3, Math.max(2, Math.floor(nameNormLength / 5)));
}

/** Classic dynamic-programming Levenshtein distance. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prevRow: number[] = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prevRow[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const currRow: number[] = new Array(b.length + 1);
    currRow[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      currRow[j] = Math.min(
        prevRow[j]! + 1,
        currRow[j - 1]! + 1,
        prevRow[j - 1]! + cost,
      );
    }
    prevRow = currRow;
  }
  return prevRow[b.length]!;
}

/**
 * Token-tier matching.
 *
 * Single-token queries match when the token equals one of the name's boundary
 * tokens. Multi-token queries match when the query tokens, in order, can be
 * partitioned into one group per name token (also in order, every name token
 * used, every query token consumed), where each concatenated group matches its
 * name token by prefix relation: equal, or one is a prefix of the other. This
 * lets "side nav bar" align to "SidebarNav" (side|nav-bar -> side, bar) while
 * "nav side" fails because no in-order alignment exists.
 */
function tokenMatch(queryTokens: string[], nameTokens: string[]): boolean {
  if (queryTokens.length === 0 || nameTokens.length === 0) return false;
  if (queryTokens.length === 1) {
    return nameTokens.includes(queryTokens[0]!);
  }
  if (queryTokens.length < nameTokens.length) return false;

  const groupMatchesToken = (group: string, token: string): boolean =>
    group === token || token.startsWith(group) || group.startsWith(token);

  const memo = new Map<number, boolean>();
  const encode = (qi: number, ti: number) => qi * (nameTokens.length + 1) + ti;
  const walk = (qi: number, ti: number): boolean => {
    if (qi === queryTokens.length) return ti === nameTokens.length;
    if (ti === nameTokens.length) return false;
    const key = encode(qi, ti);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result = false;
    let group = "";
    for (let g = qi; g < queryTokens.length && !result; g++) {
      group = g === qi ? queryTokens[g]! : group + queryTokens[g]!;
      if (groupMatchesToken(group, nameTokens[ti]!) && walk(g + 1, ti + 1)) {
        result = true;
      }
    }
    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

/**
 * Rank entity candidates against a free-form name query.
 *
 * Tiers are evaluated in priority order and every candidate gets its best
 * (first) matching tier. Results are sorted by tier, then score descending,
 * then exported-first, then shorter (more specific) name, then name
 * alphabetically for full determinism. When `opts.recall` is set, candidates
 * that match no strict tier fall through to the lowest "recall" tier (scored
 * by informative-token presence) instead of being dropped.
 */
export function rankEntityCandidates(
  query: string,
  candidates: EntityCandidate[],
  opts?: RankOptions,
): RankedEntityCandidate[] {
  const explicitMaxLevenshtein = opts?.maxLevenshtein;
  const limit = opts?.limit ?? 25;
  const recallEnabled = opts?.recall === true;

  const trimmed = query.trim();
  if (!trimmed) return [];

  const queryLower = trimmed.toLowerCase();
  const queryNorm = normalizeEntityName(trimmed);
  // Queries shorter than 2 chars may only match the exact/case-insensitive
  // tiers; edit distance and token splitting on 0-1 characters is noise.
  const shortQuery = trimmed.length < 2;
  const queryTokens = shortQuery ? [] : splitQueryTokens(trimmed);
  const queryTokenChars = queryTokens.join("").length;
  // An empty normalized query would substring-match everything.
  const useFuzzyTiers = !shortQuery && queryNorm.length > 0;
  const recallTokens = recallEnabled ? informativeQueryTokens(trimmed) : [];
  // The recall tier is meaningless without informative tokens; 1-char
  // queries and stopword-only queries never produce it.
  const useRecallTier = recallEnabled && recallTokens.length > 0 && useFuzzyTiers;

  const ranked: RankedEntityCandidate[] = [];

  for (const candidate of candidates) {
    const name = candidate.name;
    if (!name) continue;

    const nameNorm = normalizeEntityName(name);
    const displayNameNorm = candidate.displayName
      ? normalizeEntityName(candidate.displayName)
      : undefined;

    let tier: MatchTier | undefined;
    let score = 0;

    if (name === trimmed) {
      tier = "exact";
      score = scoreFor("exact", 0);
    } else if (name.toLowerCase() === queryLower) {
      tier = "case-insensitive";
      score = scoreFor("case-insensitive", 0);
    } else if (useFuzzyTiers) {
      if (queryNorm === nameNorm || (displayNameNorm && queryNorm === displayNameNorm)) {
        tier = "normalized";
        const matchedLen = queryNorm === nameNorm ? nameNorm.length : displayNameNorm!.length;
        score = scoreFor("normalized", Math.abs(queryNorm.length - matchedLen));
      } else if (nameNorm.includes(queryNorm)) {
        // Substring is one-directional: query inside the name only. A long
        // query that merely contains a short name must not match here.
        tier = "substring";
        score = scoreFor("substring", nameNorm.length - queryNorm.length);
      } else if (
        queryTokens.length > 0 &&
        tokenMatch(queryTokens, splitBoundaryTokens(name))
      ) {
        tier = "token";
        const nameTokenChars = splitBoundaryTokens(name).join("").length;
        score = scoreFor("token", nameTokenChars - queryTokenChars);
      } else {
        // Edit distance is computed against the normalized name AND the
        // normalized displayName (when present); tiny strings (<= 3 chars)
        // are excluded per comparison — edit distance on them is noise.
        // Without an explicit bound each shape earns compound headroom.
        let matchedDistance = Number.POSITIVE_INFINITY;
        if (nameNorm.length > 3) {
          const d = levenshtein(queryNorm, nameNorm);
          if (d <= (explicitMaxLevenshtein ?? levenshteinBoundFor(nameNorm.length))) {
            matchedDistance = d;
          }
        }
        if (displayNameNorm && displayNameNorm.length > 3) {
          const d = levenshtein(queryNorm, displayNameNorm);
          if (d <= (explicitMaxLevenshtein ?? levenshteinBoundFor(displayNameNorm.length))) {
            matchedDistance = Math.min(matchedDistance, d);
          }
        }
        if (matchedDistance !== Number.POSITIVE_INFINITY) {
          tier = "levenshtein";
          score = scoreFor("levenshtein", 0, matchedDistance);
        } else if (useRecallTier) {
          const recallScore = recallMatchScore(recallTokens, nameNorm);
          if (recallScore >= 0) {
            tier = "recall";
            score = recallScore;
          }
        }
      }
    }

    if (!tier) continue;
    ranked.push({ ...candidate, matchTier: tier, score });
  }

  const tierIndex = (t: MatchTier) => TIER_ORDER.indexOf(t);
  ranked.sort((a, b) => {
    const byTier = tierIndex(a.matchTier) - tierIndex(b.matchTier);
    if (byTier !== 0) return byTier;
    if (a.score !== b.score) return b.score - a.score;
    if (a.isExported !== b.isExported) return a.isExported ? -1 : 1;
    if (a.name.length !== b.name.length) return a.name.length - b.name.length;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return 0;
  });

  return sliceWithDiversityGuard(ranked, limit);
}

/** Max results allowed to share one normalized name. */
const MAX_PER_NAME = 10;

/**
 * Crowding guard: walk the sorted list and keep no more than
 * MAX_PER_NAME (10) results with the same normalized name. A large corpus
 * can hold dozens of same-named non-component entities (properties, enum
 * members, variables named e.g. `modal`); without the cap they fill the
 * limit and evict the actual components the query is about. Ties across
 * ranks still decide which 10 win — the first ones in sort order.
 */
function sliceWithDiversityGuard(
  ranked: RankedEntityCandidate[],
  limit: number,
): RankedEntityCandidate[] {
  const slice: RankedEntityCandidate[] = [];
  const perName = new Map<string, number>();
  for (const entry of ranked) {
    if (slice.length >= Math.max(0, limit)) break;
    const key = normalizeEntityName(entry.name);
    const count = perName.get(key) ?? 0;
    if (count >= MAX_PER_NAME) continue;
    perName.set(key, count + 1);
    slice.push(entry);
  }
  return slice;
}
