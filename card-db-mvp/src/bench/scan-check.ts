// Scanner check on real catalog cards: renders synthetic phone photos of a
// sample of cards (tilt, glare, blur, background; see augment.ts) and runs each
// through visionIdentify() — the exact path an upload takes — then tallies right
// card, auto-matched and WRONG auto-matches. Read-only: nothing is written.
//
//   node --env-file-if-exists=.env src/bench/scan-check.ts [options]
//     --per-game=12             cards sampled per game (fixed order, repeatable)
//     --numberless              only cards printed without a collector number
//     --min-id=N                only cards with id >= N (e.g. just imported)
//     --games=pokemon,mtg       games to sample (default: every game)
//     --conditions=phone,tilt   synthetic conditions (default: clean,phone,tilt,glare)
//     --any-game                also run each photo with Database = "Any game"
//     --twins                   only cards sold as several products with the same name and
//                               number (a Cosmos Holo promo, a reprint); tallied as the
//                               regular card vs the tagged product
//     --tagged                  only special versions ("(Cosmos Holo)", "(15)", "[Surge Foil]") whose
//                               name also exists as a regular card, any number: the photos the
//                               matcher's prefer-the-regular-card rule can move
//     --vintage                 only Magic's old core sets (Alpha to Fourth, Summer Magic) and the
//                               Collector's / International Edition reproductions of them,
//                               --per-game cards per set; tallied per set
//
// Only cards the active matcher has indexed are sampled (card_embeddings for
// VISION_PROVIDER=embed, card_image_hashes otherwise): a card it has no picture
// of can't be found by photo, which hash:catalog / embed:catalog report.

import { query, close } from "../pg.ts";
import { visionIdentify } from "../app/vision.ts";
import { fetchImage } from "../app/hashindex.ts";
import { synthesize, seedOf } from "./augment.ts";

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const perGame = Number(arg("per-game") ?? 12);
const numberless = process.argv.includes("--numberless");
const minId = Number(arg("min-id") ?? 0);
const games = arg("games")?.split(",").filter(Boolean);
const conditions = (arg("conditions") ?? "clean,phone,tilt,glare").split(",").filter(Boolean);
const anyGame = process.argv.includes("--any-game");
const twinsOnly = process.argv.includes("--twins");
const taggedOnly = process.argv.includes("--tagged");
const vintage = process.argv.includes("--vintage");
const VINTAGE_SETS = ["Alpha Edition", "Beta Edition", "Unlimited Edition", "Revised Edition", "Fourth Edition", "Summer Magic", "Collector's Edition", "International Edition"];
const REPRODUCTION = /^(Collector's|International) Edition$/;
const embed = (process.env.VISION_PROVIDER ?? "").toLowerCase() === "embed";
const indexTable = embed ? "card_embeddings" : "card_image_hashes";

// card name without "(Reverse Cosmos Holo)" / "[Surge Foil]" / " - 023/185" (vision.ts nameKey)
const BASE_NAME = `btrim(lower(regexp_replace(regexp_replace(regexp_replace(c.name, '\\s*\\([^)]*\\)', '', 'g'), '\\s*\\[[^]]*\\]', '', 'g'), '\\s+-\\s+[a-z]*\\d[\\w/-]*$', '', 'i')))`;
type Card = { id: number; name: string; number: string | null; set_name: string; game: string; image: string };
const cards = (await query(
  `WITH twin AS (
     SELECT c.id FROM cards c JOIN sets s ON s.id=c.set_id
     WHERE $5::boolean AND c.number IS NOT NULL
       AND (s.game_id, c.number, ${BASE_NAME}) IN (
         SELECT s.game_id, c.number, ${BASE_NAME} FROM cards c JOIN sets s ON s.id=c.set_id
         WHERE c.number IS NOT NULL GROUP BY 1, 2, 3 HAVING count(*) > 1)),
   tagged AS (
     SELECT c.id FROM cards c JOIN sets s ON s.id=c.set_id
     WHERE $6::boolean AND c.name ~ '[([]'
       AND EXISTS (SELECT 1 FROM cards r JOIN sets rs ON rs.id=r.set_id
                   WHERE rs.game_id=s.game_id AND r.name !~ '[([]' AND lower(r.name) = ${BASE_NAME}))
   SELECT id, name, number, set_name, game, image FROM (
     SELECT c.id::int id, c.name, c.number, s.name set_name, g.slug game, COALESCE(c.image_large, c.image_small) image,
            row_number() OVER (PARTITION BY g.slug, CASE WHEN $7::text[] IS NULL THEN '' ELSE s.name END ORDER BY md5(c.id::text)) rn
     FROM cards c JOIN sets s ON s.id=c.set_id JOIN games g ON g.id=s.game_id
     WHERE EXISTS (SELECT 1 FROM ${indexTable} x WHERE x.card_id=c.id)
       AND c.id >= $1 AND ($2::boolean = false OR c.number IS NULL) AND ($3::text[] IS NULL OR g.slug = ANY($3::text[]))
       AND ($5::boolean = false OR c.id IN (SELECT id FROM twin))
       AND ($6::boolean = false OR c.id IN (SELECT id FROM tagged))
       AND ($7::text[] IS NULL OR (g.slug = 'mtg' AND s.name = ANY($7::text[])))
   ) t WHERE rn <= $4 ORDER BY game, set_name, id`,
  [minId, numberless, games ?? null, perGame, twinsOnly, taggedOnly, vintage ? VINTAGE_SETS : null]
)) as Card[];
console.log(`${cards.length} cards (${embed ? "embed" : "hash"} matcher), conditions ${conditions.join(", ")}${anyGame ? ", with and without the game chosen" : ""}`);

type Tally = { n: number; right: number; auto: number; autoWrong: number; offered?: number; repro?: number };
const tally = new Map<string, Tally>();
const wrong: string[] = [];
const misses: string[] = [];
const moved: string[] = [];
const label = (c: { name: string; set_name?: string; number?: string | null }) => `${c.name}${c.number ? ` #${c.number}` : ""}${c.set_name ? ` [${c.set_name}]` : ""}`;
for (const card of cards) {
  let img: Buffer;
  try {
    img = await fetchImage(card.image);
  } catch (e: any) {
    console.log(`  skip ${label(card)}: image ${e?.message ?? e}`);
    continue;
  }
  for (const cond of conditions) {
    let photo: Awaited<ReturnType<typeof synthesize>>;
    try {
      photo = await synthesize(img, cond, seedOf(card.id, cond));
    } catch (e: any) {
      console.log(`  skip ${label(card)}: ${e?.message ?? e}`);
      break;
    }
    for (const game of anyGame ? [card.game, ""] : [card.game]) {
      const r = await visionIdentify({ data: photo.jpeg, filename: "IMG_1234.jpg", contentType: "image/jpeg" }, { game: game || undefined, language: "EN" });
      const kind = twinsOnly ? (/[([]/.test(card.name) ? " tagged" : " regular") : vintage ? ` ${card.set_name}` : "";
      const k = `${card.game}${kind}${game ? "" : " (any game)"} / ${cond}`;
      const t = tally.get(k) ?? { n: 0, right: 0, auto: 0, autoWrong: 0 };
      const best = r.result.best;
      const ok = best?.card_id === card.id;
      t.n++;
      if (ok) t.right++;
      if (r.result.status === "matched") {
        t.auto++;
        if (!ok) {
          t.autoWrong++;
          wrong.push(`${k}: ${label(card)} -> ${best ? label(best as any) : "nothing"}`);
        }
      } else if (!ok && cond !== "glare") {
        const inAlts = r.result.alternatives.some((a) => a.card_id === card.id);
        misses.push(`${k}: ${label(card)} -> ${best ? label(best as any) : "nothing"}${inAlts ? " (right card offered as an alternative)" : ""}`);
      }
      // the matcher put a regular card above the tagged product the embedding picked
      const raw = r.vision?.raw as
        | {
            twin_of?: { card_id: number; art: number; gap: number; same_number: boolean } | null;
            reprint_of?: { card_id: number; sim: number; gap: number } | null;
            runner_up?: { hint?: string } | null;
            hash?: { card_id?: number } | null;
          }
        | undefined;
      const tw = raw?.twin_of;
      if (tw) {
        const was = tw.card_id === card.id ? "LOST" : ok ? "GAINED" : "wrong→wrong";
        moved.push(`${was.padEnd(11)} art ${tw.art.toFixed(3)} gap ${tw.gap.toFixed(3)} ${tw.same_number ? "same #" : "other #"}  ${k}: ${label(card)} | ${raw?.runner_up?.hint ?? tw.card_id} -> ${best ? label(best as any) : "nothing"}`);
      }
      // vintage Magic: an original printing put above the reproduction the embedding picked
      const rp = raw?.reprint_of;
      if (rp) {
        const was = rp.card_id === card.id ? "LOST" : ok ? "GAINED" : "wrong→wrong";
        const offered = !ok && r.result.alternatives.some((a) => a.card_id === card.id) ? " (offered)" : "";
        moved.push(`${was.padEnd(11)} sim ${rp.sim.toFixed(3)} gap ${rp.gap.toFixed(3)} hash ${raw?.hash?.card_id === rp.card_id ? "=repro" : raw?.hash?.card_id === best?.card_id ? "=pick " : "other "}  ${k}: ${label(card)} | ${raw?.runner_up?.hint ?? rp.card_id} -> ${best ? label(best as any) : "nothing"}${offered}`);
      }
      if (vintage && !ok && best && REPRODUCTION.test((best as any).set_name ?? "") && !REPRODUCTION.test(card.set_name)) t.repro = (t.repro ?? 0) + 1;
      if (vintage && !ok && r.result.alternatives.some((a) => a.card_id === card.id)) t.offered = (t.offered ?? 0) + 1;
      tally.set(k, t);
    }
  }
}
console.log("");
const extra = (t: Tally) => (vintage ? `  offered ${String(t.offered ?? 0).padStart(3)}  reproduction on top ${t.repro ?? 0}` : "");
for (const [k, t] of [...tally].sort()) console.log(`${k.padEnd(vintage ? 50 : 34)} right ${String(t.right).padStart(3)}/${t.n}  auto-matched ${String(t.auto).padStart(3)}  WRONG auto ${t.autoWrong}${extra(t)}`);
const all = [...tally.values()].reduce(
  (a, t) => ({ n: a.n + t.n, right: a.right + t.right, auto: a.auto + t.auto, autoWrong: a.autoWrong + t.autoWrong, offered: (a.offered ?? 0) + (t.offered ?? 0), repro: (a.repro ?? 0) + (t.repro ?? 0) }),
  { n: 0, right: 0, auto: 0, autoWrong: 0 } as Tally
);
console.log(`TOTAL right ${all.right}/${all.n}, auto-matched ${all.auto}, WRONG auto-matches ${all.autoWrong}${vintage ? `, right card offered ${all.offered}, reproduction on top of an original ${all.repro}` : ""}`);
if (wrong.length) console.log("\nWrong auto-matches:\n  " + wrong.join("\n  "));
if (moved.length) console.log(`\nRegular card / original printing put above what the embedding picked (${moved.length}):\n  ` + moved.sort().join("\n  "));
if (misses.length) console.log(`\nSent to review with another card on top (${misses.length}):\n  ` + misses.slice(0, 40).join("\n  "));
await close();
