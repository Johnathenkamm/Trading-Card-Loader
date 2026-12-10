// Small shared helpers. No dependencies.

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)+/g, "")
    .slice(0, 80);
}

const ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
/** Escape text for safe HTML interpolation. */
export function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
}

/** Escape for use inside a JSON-LD <script> block. */
export function jsonLd(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

export function money(cents: number | null | undefined, currency = "USD"): string {
  if (cents == null) return "—";
  const n = cents / 100;
  const sym = currency === "USD" ? "$" : currency === "EUR" ? "€" : "";
  return sym + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function pct(n: number): string {
  const s = (n >= 0 ? "+" : "") + (n * 100).toFixed(1) + "%";
  return s;
}

/** Deterministic PRNG (mulberry32) so demo data is stable across seeds. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function isoDaysAgo(days: number, from = new Date("2026-08-23T00:00:00Z")): string {
  const d = new Date(from);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export function fmtDate(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** Levenshtein distance, capped for speed. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const al = a.length,
    bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  let prev = new Array(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;
  for (let i = 1; i <= al; i++) {
    let cur = [i];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= bl; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[bl];
}

export function numberSort(num: string | null | undefined): number | null {
  if (!num) return null;
  const s = String(num);
  // set-prefixed numbers ("OP11-117", "EB02-005", "ST01-001"): the card index is the last group
  const op = s.match(/^[a-z]{1,4}\d{1,3}-(\d{1,4})/i);
  if (op) return parseInt(op[1], 10);
  const m = s.match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

/** Small words a query may have dropped ("Duskmourn: House of Horror" reaches
 *  identify as "duskmourn house horror"), so a set name matches with or without them. */
const SET_STOP = new Set(["the", "a", "an", "of", "and"]);

export type SetName = { slug: string; name: string };

/** Words that name a game. Alone they are no set, though a set name may start
 *  with them ("One Piece Promotion Cards", "Pokemon GO"). */
export const GAME_TERMS = new Set(["pokemon", "pokémon", "mtg", "magic", "gathering", "one", "piece", "onepiece", "optcg"]);

/** Find a known set spoken inside query terms and consume its tokens.
 *  Accepts the full set name, the name + trailing "set" ("base set" -> "Base"),
 *  or any >= 2-token contiguous run of the name ("neon dynasty" -> "Kamigawa:
 *  Neon Dynasty"); a run of game words only ("one piece") is none. A set
 *  follows the card's name, so a whole set name that ends the query (game
 *  words aside) wins: "monkey d luffy alternate art time battle" is The Time
 *  of Battle, not "Starter Deck 8: Monkey.D.Luffy" — but a part of one ("…
 *  eustass captain kid jewelry bonney") does not beat a longer run. Then the
 *  longest run; on a tie the later one, then the set it covers more of —
 *  "dominaria united" is "Dominaria United", not "Commander: Dominaria
 *  United". `at`/`len` place the run in `terms`. Shared by public search and
 *  the identify matcher. */
export function matchSet(
  terms: string[],
  sets: SetName[]
): { slug: string; label: string; terms: string[]; at: number; len: number } | null {
  const tokensOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter(Boolean);
  let best: { slug: string; label: string; at: number; len: number; rest: number } | null = null;
  let tail = terms.length;
  while (tail > 0 && GAME_TERMS.has(terms[tail - 1])) tail--;
  const last = (at: number, len: number, rest: number) => rest === 0 && at + len >= tail;
  // Same length: the run nearer the end wins ("team rocket's houndoom
  // destined rivals" is Destined Rivals, not the set "Team Rocket"), then
  // the set the run covers more of.
  const better = (at: number, len: number, rest: number) =>
    !best ||
    (last(at, len, rest) !== last(best.at, best.len, best.rest)
      ? last(at, len, rest)
      : len > best.len || (len === best.len && (at > best.at || (at === best.at && rest < best.rest))));
  for (const s of sets) {
    const full = tokensOf(s.name);
    const short = full.filter((t) => !SET_STOP.has(t));
    for (const key of short.length >= 2 && short.length < full.length ? [full, short] : [full]) {
      const candidates: string[][] = [key];
      if (key[key.length - 1] !== "set") candidates.push([...key, "set"]);
      for (let start = 0; start < key.length; start++) {
        for (let end = key.length; end - start >= 2; end--) {
          if (start === 0 && end === key.length) continue; // already covered
          candidates.push(key.slice(start, end));
        }
      }
      for (const cand of candidates) {
        if (cand.every((t) => GAME_TERMS.has(t))) continue;
        const rest = Math.max(0, key.length - cand.length); // set-name words the query didn't say
        for (let i = 0; i + cand.length <= terms.length; i++) {
          if (cand.every((t, j) => terms[i + j] === t)) {
            if (better(i, cand.length, rest)) best = { slug: s.slug, label: s.name, at: i, len: cand.length, rest };
          }
        }
      }
    }
  }
  if (!best) return null;
  const rest = [...terms.slice(0, best.at), ...terms.slice(best.at + best.len)];
  return { slug: best.slug, label: best.label, terms: rest, at: best.at, len: best.len };
}

export async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
