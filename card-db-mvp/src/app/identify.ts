// Card identification (spec §2, build plan §6.1 "the AI core").
//
// The production system fine-tunes a vision/retrieval model on catalog images
// and improves it with confirmed matches from the review queue. Offline, the
// realistic and genuinely useful stand-in is catalog matching: parse what the
// seller typed/scanned (name, number, set, finish, condition, language, grade,
// qty), rank catalog candidates, and confidence-score the top match. This is
// also exactly the "manual card search / show alternatives" path the spec
// requires regardless of how the first guess was produced — so the vision model
// drops in later behind the same IdentifyResult contract, feeding image_url.

import { query, toPg, getVariants } from "../pg.ts";
import type { Variant } from "../db.ts";
import { levenshtein, numberSort, matchSet } from "../util.ts";
import type { SetName } from "../util.ts";

export type Parsed = {
  nameTerms: string[];
  number: string | null;
  finish: string | null;
  finishLabel: string | null;
  /** The words the finish was read from ("etched"): the catalog spells some
   *  printings in the card's name instead ("… (Foil Etched)", a Foil variant). */
  finishText: string | null;
  condition: string | null;
  language: string | null;
  grade: string | null;
  quantity: number;
  raw: string;
  /** Set spoken in the input, resolved against the catalog (identify() fills these). */
  setSlug?: string | null;
  setLabel?: string | null;
};

export type Candidate = {
  card_id: number;
  variant_id: number;
  name: string;
  number: string | null;
  rarity: string | null;
  set_name: string;
  set_slug: string;
  game_name: string;
  game_slug: string;
  image: string | null;
  finish: string;
  finish_label: string;
  language: string;
  score: number; // 0..1
};

export type IdentifyResult = {
  parsed: Parsed;
  best: Candidate | null;
  alternatives: Candidate[];
  confidence: number; // 0..1
  status: "matched" | "needs_review" | "failed";
};

export const AUTO_THRESHOLD = 0.9; // >= auto-matches; below routes to review (build plan §4.5)
const MIN_MATCH = 0.5; // below this, treat as failed even with candidates

/**
 * Advanced Matching Options (app/matching.ts). Exclusions remove candidates
 * before scoring; priorities add a bounded score boost so a card from a set the
 * seller said they're scanning wins ties (and clears the auto-match bar) over
 * the same name in another set.
 */
export type IdentifyOptions = {
  prioritizeSets?: string[]; // set slugs
  excludeSets?: string[];
  prioritizeTerms?: string[]; // lower-case keywords against name + set name
  excludeTerms?: string[];
  /** Restrict candidates to one game (the batch's "Database": pokemon, mtg, onepiece …). */
  game?: string;
  /**
   * The batch's printed language (EN, JP …). Photo matching only (vision.ts
   * photoGamePool): with "Any game" it picks the language edition of a game,
   * so an English scan never lands on its Japanese twin. Text lookups ignore it.
   */
  language?: string;
  /**
   * How many candidates to return (best + alternatives); default 5. Manual
   * search asks for more: "bisharp" has a dozen printings, and with five the
   * one the seller holds looked missing from the catalog.
   */
  maxResults?: number;
};
const PRIORITY_SET_BOOST = 0.1;
const PRIORITY_TERM_BOOST = 0.05;
const LANGUAGE_PREFER_WINDOW = 0.1; // a printing in the typed language wins within this of the top score

// ---- finish parsing -------------------------------------------------------
// Order matters: check "reverse" before "holo", "1st edition holo" before "1st".
const FINISH_RULES: Array<{ re: RegExp; finish: string; label: string }> = [
  { re: /\b(1st|first)\s*ed(ition)?\s*holo/i, finish: "1st_edition_holofoil", label: "1st Edition Holo" },
  { re: /\b(1st|first)\s*ed(ition)?\b/i, finish: "1st_edition", label: "1st Edition" },
  { re: /\brev(erse)?\s*(holo|foil)?\b/i, finish: "reverse_holofoil", label: "Reverse Holo" },
  { re: /\betched\b/i, finish: "etched", label: "Etched Foil" },
  { re: /\bunlimited\s*holo\b/i, finish: "unlimited_holofoil", label: "Unlimited Holo" },
  { re: /\bunlimited\b/i, finish: "unlimited", label: "Unlimited" },
  { re: /\bholo(foil)?\b/i, finish: "holofoil", label: "Holo" },
  { re: /\bfoil\b/i, finish: "foil", label: "Foil" },
  { re: /\b(non[\s-]?foil|non[\s-]?holo|normal|regular)\b/i, finish: "normal", label: "Normal" },
];

const CONDITION_RULES: Array<{ re: RegExp; code: string }> = [
  { re: /\b(nm|near\s*mint|mint)\b/i, code: "NM" },
  { re: /\b(lp|lightly\s*played|light\s*play)\b/i, code: "LP" },
  { re: /\b(mp|moderately\s*played|moderate\s*play)\b/i, code: "MP" },
  { re: /\b(hp|heavily\s*played|heavy\s*play)\b/i, code: "HP" },
  { re: /\b(dmg|damaged|poor)\b/i, code: "DMG" },
];

const LANG_RULES: Array<{ re: RegExp; code: string }> = [
  { re: /\b(jpn?|japanese)\b/i, code: "JP" },
  { re: /\b(ger|german|deutsch)\b/i, code: "DE" },
  { re: /\b(fr|french|francais)\b/i, code: "FR" },
  { re: /\b(it|italian)\b/i, code: "IT" },
  { re: /\b(sp|es|spanish)\b/i, code: "ES" },
  { re: /\b(pt|portuguese)\b/i, code: "PT" },
  { re: /\b(kr|korean)\b/i, code: "KR" },
  { re: /\b(zh|chinese)\b/i, code: "ZH" },
  { re: /\b(en|eng|english)\b/i, code: "EN" },
];

const STOP = new Set(["the", "a", "an", "of", "and", "card", "tcg"]);

/** Where in `s` the words of the set it names start (matchSet over its name terms). */
function setWordStarts(s: string, sets: SetName[]): Set<number> {
  const words = [...s.matchAll(/[a-z0-9]+/gi)].filter((w) => !STOP.has(w[0].toLowerCase()));
  const m = matchSet(words.map((w) => w[0].toLowerCase()), sets);
  return new Set(m ? words.slice(m.at, m.at + m.len).map((w) => w.index!) : []);
}

/** A set-prefixed collector number ("EB02-005", "OP11-117", "ST01-001", promo "P-085") names its set already. */
export const numberNamesSet = (n: string | null | undefined): boolean => !!n && /^[a-z]{1,4}\d{0,3}-\d{1,4}$/i.test(n);

/** `sets` (every set's slug + name) lets a number that ends a set name stay part of it. */
export function parseInput(raw: string, opts: { sets?: SetName[] } = {}): Parsed {
  let s = " " + raw.trim() + " ";
  const eat = (re: RegExp): RegExpMatchArray | null => {
    const m = s.match(re);
    if (m) s = s.replace(m[0], " ");
    return m;
  };

  // quantity: "3x", "x3", "qty 3"
  let quantity = 1;
  const qm = s.match(/\b(?:qty\s*)?(\d{1,3})\s*x\b/i) || s.match(/\bx\s*(\d{1,3})\b/i);
  if (qm) {
    quantity = Math.max(1, Math.min(999, Number(qm[1])));
    s = s.replace(qm[0], " ");
  }

  // grade: PSA/CGC/BGS/SGC/TAG/ACE 10
  let grade: string | null = null;
  const gm = eat(/\b(psa|cgc|bgs|sgc|tag|ace)\s*(10|[1-9](?:\.\d)?)\b/i);
  if (gm) grade = `${gm[1].toUpperCase()} ${gm[2]}`;

  // finish
  let finish: string | null = null;
  let finishLabel: string | null = null;
  let finishText: string | null = null;
  for (const r of FINISH_RULES) {
    const m = s.match(r.re);
    if (m) {
      finish = r.finish;
      finishLabel = r.label;
      finishText = m[0].trim().toLowerCase();
      s = s.replace(m[0], " ");
      break;
    }
  }

  // condition
  let condition: string | null = null;
  for (const r of CONDITION_RULES) {
    const m = s.match(r.re);
    if (m) {
      condition = r.code;
      s = s.replace(m[0], " ");
      break;
    }
  }

  // language (only strip if it looks intentional — avoid eating name words)
  let language: string | null = null;
  for (const r of LANG_RULES) {
    const m = s.match(r.re);
    if (m) {
      language = r.code;
      s = s.replace(m[0], " ");
      break;
    }
  }

  // number: "#119", "020/189", "4/102", One Piece "OP11-117" / "EB02-005" / "ST01-001" / "P-085",
  // else a lone "SV049" or integer. A set name can end in a lone number too
  // ("Modern Horizons 3", "Jumpstart 2022", "SV10: Destined Rivals"): given the
  // sets, one inside the set the words spell stays a set word. Of several, the
  // last is the number: one before it is the name's ("Michelangelo, Weirdness
  // to 11 (Showcase) 288", "Gardevoir ex - 2004 (Kevin Nguyen) 7").
  let number: string | null = null;
  const take = (m: RegExpMatchArray): string => {
    s = s.slice(0, m.index) + " " + s.slice(m.index! + m[0].length);
    return m[1];
  };
  const explicit =
    s.match(/#\s*([a-z]{0,3}\d+[a-z]?(?:\/\d+)?)/i) ||
    s.match(/\b([a-z]{1,3}\d{0,2}-\d{3})\b/i) ||
    s.match(/\b(\d{1,4}\/\d{1,4})\b/);
  if (explicit) number = take(explicit);
  else {
    const inSet = opts.sets ? setWordStarts(s, opts.sets) : null;
    const last = (re: RegExp) => [...s.matchAll(re)].filter((m) => !inSet?.has(m.index!)).pop();
    const lone = last(/\b([a-z]{1,3}\d{1,4})\b/gi) ?? last(/\b(\d{1,4})\b/g);
    if (lone) number = take(lone);
  }

  const nameTerms = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t));

  return { nameTerms, number, finish, finishLabel, finishText, condition, language, grade, quantity, raw: raw.trim() };
}

// ---- candidate scoring ----------------------------------------------------

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function numericPart(n: string | null): number | null {
  return numberSort(n);
}

/** "004/102" → "4/102", "ST01-005" → "st1-5": case- and leading-zero-insensitive form. */
function normNumber(n: string): string {
  return n
    .toLowerCase()
    .replace(/\d+/g, (d) => String(parseInt(d, 10)))
    .replace(/[^a-z0-9/-]/g, "");
}
const numberIsQualified = (norm: string) => norm.includes("/") || /[a-z]/.test(norm);

/**
 * How well a typed collector number fits a card's: 1 = the same number;
 * 0 = a different card index; in between when the index agrees but a set
 * prefix or card count the user typed does not ("ST01-005" vs "ST29-005",
 * "4/102" vs "4/130" — with the full catalogs those are different cards).
 * A bare index ("4") agrees with any "4/…". null when either side is missing.
 */
function numberMatch(want: string | null, have: string | null): number | null {
  if (!want || !have) return null;
  const w = normNumber(want);
  const h = normNumber(have);
  if (w === h) return 1;
  const wn = numericPart(want);
  const hn = numericPart(have);
  if (wn == null || hn == null || wn !== hn) return 0;
  if (!numberIsQualified(w)) return 1; // "4" vs "4/102": nothing typed that could disagree
  if (!numberIsQualified(h)) return 0.8; // card stores a bare index
  return 0.35; // same index, different set prefix or card count
}

/**
 * A typed number can be a word of the card's name instead of its collector
 * number ("Mr.13 & Ms.Friday", "Swamp (135)", "Gardevoir ex - 2004 (…)"). This
 * pattern finds it in a lower-cased name, leading zeros aside — in JS and in
 * Postgres alike. null for a number no name spells ("4/102", "OP01-024").
 */
export function numberWordPattern(number: string): string | null {
  const m = number.toLowerCase().match(/^([a-z]*)(\d+)$/);
  return m ? `(^|[^a-z0-9])${m[1]}0*${parseInt(m[2], 10)}($|[^a-z0-9])` : null;
}
function nameHasNumber(name: string, number: string | null): boolean {
  const p = number ? numberWordPattern(number) : null;
  return !!p && new RegExp(p).test(name.toLowerCase());
}

type Row = {
  id: number;
  name: string;
  number: string | null;
  rarity: string | null;
  image_small: string | null;
  image_large: string | null;
  set_name: string;
  set_slug: string;
  game_name: string;
  game_slug: string;
};

async function fetchRows(parsed: Parsed): Promise<Row[]> {
  const select = `SELECT c.id, c.name, c.number, c.rarity, c.image_small, c.image_large,
      s.name AS set_name, s.slug AS set_slug, g.name AS game_name, g.slug AS game_slug
    FROM cards c JOIN sets s ON s.id=c.set_id JOIN games g ON g.id=s.game_id`;
  // A recognized set narrows every stage (and its tokens are already out of nameTerms).
  const setCond = parsed.setSlug ? " AND s.slug = ?" : "";
  const setParams = parsed.setSlug ? [parsed.setSlug] : [];

  // Primary: every name term must appear in search_text (precise).
  const terms = parsed.nameTerms.filter((t) => t.length >= 2);
  if (terms.length) {
    const where = terms.map(() => "c.search_text LIKE ?").join(" AND ");
    const rows = await query<Row>(
      toPg(`${select} WHERE ${where}${setCond} LIMIT 80`),
      [...terms.map((t) => `%${t}%`), ...setParams]
    );
    // Popular names have hundreds of printings (Monkey.D.Luffy, Pikachu), so the
    // 80-row cap can miss the one the typed number points at: always add the
    // name hits that share the number's index.
    const ns = parsed.number ? numericPart(parsed.number) : null;
    if (rows.length && ns != null) {
      const byNumber = await query<Row>(
        toPg(`${select} WHERE ${where} AND c.number_sort=?${setCond} LIMIT 80`),
        [...terms.map((t) => `%${t}%`), ns, ...setParams]
      );
      const seen = new Set(rows.map((r) => r.id));
      for (const r of byNumber) if (!seen.has(r.id)) rows.push(r);
    }
    if (rows.length) return rows;
  }

  // Relax: match the longest single term (recall).
  const longest = [...parsed.nameTerms].sort((a, b) => b.length - a.length)[0];
  if (longest) {
    const rows = await query<Row>(
      toPg(`${select} WHERE c.search_text LIKE ?${setCond} LIMIT 80`),
      [`%${longest}%`, ...setParams]
    );
    if (rows.length) return rows;
  }

  // Typo tolerance: trigram close-match on the card name (idx_cards_name_trgm),
  // so a pasted "chorizard 4/102" still reaches scoring instead of failing.
  if (terms.length) {
    const rows = await query<Row>(
      toPg(`${select} WHERE lower(c.name) % ?${setCond} LIMIT 80`),
      [terms.join(" "), ...setParams]
    );
    if (rows.length) return rows;
  }

  // Last resort: if only a number was given, match by number.
  if (parsed.number) {
    const ns = numericPart(parsed.number);
    if (ns != null)
      return await query<Row>(toPg(`${select} WHERE c.number_sort=?${setCond} LIMIT 80`), [ns, ...setParams]);
  }
  return [];
}

// Token equivalence with typo slack: exact/substring, or a small edit distance
// on longer tokens — so trigram-recalled candidates ("chorizard") score fairly.
function tokenMatches(a: string, b: string): boolean {
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const len = Math.min(a.length, b.length);
  if (len >= 6) return levenshtein(a, b) <= 2;
  if (len >= 4) return levenshtein(a, b) <= 1;
  return false;
}

function scoreRow(parsed: Parsed, row: Row): number {
  // a typed number that is a word of this card's name counts as a name word, and as matched
  const numberInName = nameHasNumber(row.name, parsed.number);
  const inputTokens = numberInName ? [...parsed.nameTerms, parsed.number!.toLowerCase()] : parsed.nameTerms;
  const nameTokens = tokenize(row.name);
  const haystack = tokenize(`${row.name} ${row.set_name} ${row.game_name}`);

  // recall: how much of the catalog card's NAME the input covered
  const nameHits = nameTokens.filter((t) => inputTokens.some((i) => tokenMatches(i, t)));
  const recall = nameTokens.length ? nameHits.length / nameTokens.length : 0;

  // precision: how much of what the user typed is accounted for by name+set+game
  const covered = inputTokens.filter((i) => haystack.some((h) => tokenMatches(h, i)));
  const precision = inputTokens.length ? covered.length / inputTokens.length : recall;

  // whole-string similarity as a tie-breaker on close names
  const joined = parsed.nameTerms.join(" ");
  const nm = row.name.toLowerCase();
  const strSim = joined ? Math.max(0, 1 - levenshtein(joined, nm) / Math.max(joined.length, nm.length)) : 0;

  let textScore = 0.5 * recall + 0.35 * precision + 0.15 * strSim;

  // number component
  let numberScore = 0.4; // neutral when unknown
  if (parsed.number) {
    const m = numberMatch(parsed.number, row.number);
    if (m != null) numberScore = m;
    else if (numericPart(parsed.number) != null && row.number == null) numberScore = 0.2;
    if (numberInName) numberScore = 1;
  }

  let wText = 0.75,
    wNum = 0.25;
  if (!parsed.number) {
    wText = 1;
    wNum = 0;
  }
  return wText * textScore + wNum * numberScore;
}

async function pickVariant(cardId: number, finish: string | null, language: string | null): Promise<Variant | null> {
  const all = await getVariants(cardId);
  if (all.length === 0) return null;
  // A parsed language ("japanese") narrows to that language's printings when the
  // catalog has them; otherwise fall back to every printing of the card.
  const inLang = language ? all.filter((v) => v.language && v.language.toUpperCase() === language.toUpperCase()) : [];
  const vs = inLang.length ? inLang : all;
  if (finish) {
    const exact = vs.find((v) => v.finish === finish);
    if (exact) return exact;
    const partial = vs.find((v) => v.finish.includes(finish) || finish.includes(v.finish));
    if (partial) return partial;
  }
  return vs.find((v) => v.is_default) === undefined ? vs[0] : vs.find((v) => v.is_default)!;
}

function rowCandidate(r: Row, v: Variant, language: string | null, score: number): Candidate {
  return {
    card_id: r.id,
    variant_id: v.id,
    name: r.name,
    number: r.number,
    rarity: r.rarity,
    set_name: r.set_name,
    set_slug: r.set_slug,
    game_name: r.game_name,
    game_slug: r.game_slug,
    image: r.image_small || r.image_large,
    finish: v.finish,
    finish_label: v.finish_label,
    language: language || v.language,
    score,
  };
}

/** One catalog card by id, at its default printing: for a photo recognizer that
 *  named the exact card, so nothing depends on finding it again by its text. */
export async function candidateFor(cardId: number, score: number): Promise<Candidate | null> {
  const [r] = await query<Row>(
    toPg(`SELECT c.id, c.name, c.number, c.rarity, c.image_small, c.image_large,
        s.name AS set_name, s.slug AS set_slug, g.name AS game_name, g.slug AS game_slug
      FROM cards c JOIN sets s ON s.id=c.set_id JOIN games g ON g.id=s.game_id WHERE c.id = ?`),
    [cardId]
  );
  if (!r) return null;
  const v = await pickVariant(r.id, null, null);
  return v ? rowCandidate(r, v, null, score) : null;
}

export async function identify(raw: string, opts: IdentifyOptions = {}): Promise<IdentifyResult> {
  const sets = (await query("SELECT slug, name FROM sets")) as SetName[];
  const parsed = parseInput(raw, { sets });
  const maxResults = Math.max(1, Math.min(50, Math.floor(opts.maxResults ?? 5)));

  // Set awareness: if the input speaks a set name ("charizard base set holo"),
  // consume its tokens and hard-filter candidates to that set — precision and
  // confidence both rise because set words stop reading as unmatched noise.
  // A set-prefixed collector number ("EB02-005", "OP11-117", "ST01-001") names
  // its set already, so words that merely look like a set name ("Fake Straw
  // Hat Crew" vs the set "Starter Deck 1: Straw Hat Crew") are card-name words.
  if (parsed.nameTerms.length && !numberNamesSet(parsed.number)) {
    const m = matchSet(parsed.nameTerms, sets);
    if (m && m.terms.length) {
      // only consume when card-name terms remain — "base set" alone stays a name query
      parsed.setSlug = m.slug;
      parsed.setLabel = m.label;
      parsed.nameTerms = m.terms;
    }
  }

  let fetched = await fetchRows(parsed);
  // The set guess was wrong if no card in it carries the typed number (as its
  // number or in its name: "Swamp (135)"), or none shares a word with the
  // typed name: the name's own words looked like a set
  // ("Monkey.D.Luffy (Event Pack Vol. 9)" is no card of "ST-08: Starter Deck 8
  // Monkey.D.Luffy"; only a number fallback found anything there). Drop it,
  // and a number it took as a set word is the card's again.
  if (parsed.setSlug) {
    const hasNumber =
      !parsed.number ||
      fetched.some((r) => (numberMatch(parsed.number, r.number) ?? 0) >= 0.8 || nameHasNumber(r.name, parsed.number));
    const words = parsed.nameTerms.filter((t) => t.length >= 3);
    const named = !words.length || fetched.some((r) => tokenize(r.name).some((t) => words.some((w) => tokenMatches(w, t))));
    if (!hasNumber || !named) {
      const plain = parseInput(raw);
      parsed.setSlug = undefined;
      parsed.setLabel = undefined;
      parsed.number = plain.number;
      parsed.nameTerms = plain.nameTerms;
      fetched = await fetchRows(parsed);
    }
  }

  // Advanced Matching Options: drop excluded sets/keywords, boost prioritized ones.
  const exSets = new Set(opts.excludeSets ?? []);
  const priSets = new Set(opts.prioritizeSets ?? []);
  const exTerms = opts.excludeTerms ?? [];
  const priTerms = opts.prioritizeTerms ?? [];
  const hay = (r: Row) => `${r.name} ${r.set_name}`.toLowerCase();
  const game = (opts.game ?? "").trim().toLowerCase();
  const rows = fetched.filter((r) => (!game || r.game_slug === game) && !exSets.has(r.set_slug) && !exTerms.some((t) => hay(r).includes(t)));

  // A typed language ("… japanese") prefers cards actually printed in it:
  // "Pikachu 025/165 japanese" is the Japanese 151 card, not the English one
  // with the same name and number. Ties break toward it here (so it makes the
  // shortlist); a near-tie is settled once the candidates are built, below.
  const inLanguage = new Set<number>();
  if (parsed.language && rows.length) {
    const hit = (await query(
      "SELECT DISTINCT card_id FROM card_variants WHERE card_id = ANY($1) AND upper(language) = $2",
      [rows.map((r) => r.id), parsed.language.toUpperCase()]
    )) as Array<{ card_id: number }>;
    for (const h of hit) inLanguage.add(h.card_id);
  }
  const langRank = (id: number) => (inLanguage.has(id) ? 1 : 0);

  const scored = rows
    .map((r) => {
      let score = scoreRow(parsed, r);
      if (priSets.has(r.set_slug)) score += PRIORITY_SET_BOOST;
      if (priTerms.length) score += PRIORITY_TERM_BOOST * priTerms.filter((t) => hay(r).includes(t)).length;
      return { row: r, score: Math.min(1, score) };
    })
    .sort((a, b) => b.score - a.score || langRank(b.row.id) - langRank(a.row.id))
    .slice(0, Math.max(6, maxResults));

  if (scored.length === 0) {
    return { parsed, best: null, alternatives: [], confidence: 0, status: "failed" };
  }

  const toCandidate = async (r: Row, score: number): Promise<Candidate | null> => {
    const v = await pickVariant(r.id, parsed.finish, parsed.language);
    return v ? rowCandidate(r, v, parsed.language, score) : null;
  };

  const cands = (await Promise.all(scored.map((s) => toCandidate(s.row, s.score)))).filter(
    (c): c is Candidate => c !== null
  );
  if (cands.length === 0) return { parsed, best: null, alternatives: [], confidence: 0, status: "failed" };

  // ...and a printing in the typed language within LANGUAGE_PREFER_WINDOW of
  // the top score goes first (confidence then reflects the narrower margin).
  if (inLanguage.size) {
    const top = cands[0].score;
    const i = cands.findIndex((c) => inLanguage.has(c.card_id) && c.score >= top - LANGUAGE_PREFER_WINDOW);
    if (i > 0) cands.unshift(cands.splice(i, 1)[0]);
  }

  const best = cands[0];
  const second = cands[1];

  // Confidence: top score, sharpened by the margin over the runner-up, and
  // floored high when an exact card-number match corroborates the name.
  let confidence = best.score;
  if (second) {
    const margin = best.score - second.score;
    confidence = best.score * (0.8 + 0.2 * Math.min(1, margin / 0.12));
  }
  if (parsed.number && (numberMatch(parsed.number, best.number) ?? 0) >= 0.8 && best.score >= 0.6) {
    confidence = Math.max(confidence, 0.92);
  }
  // a spoken set that matches the candidate corroborates like a number does
  if (parsed.setSlug && best.set_slug === parsed.setSlug && best.score >= 0.6) {
    confidence = Math.max(confidence, 0.9);
  }
  confidence = Math.max(0, Math.min(0.99, confidence));

  const status: IdentifyResult["status"] =
    best.score < MIN_MATCH ? "failed" : confidence >= AUTO_THRESHOLD ? "matched" : "needs_review";

  return { parsed, best, alternatives: cands.slice(1, maxResults), confidence, status };
}
