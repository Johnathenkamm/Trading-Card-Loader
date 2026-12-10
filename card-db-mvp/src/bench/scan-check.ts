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
const embed = (process.env.VISION_PROVIDER ?? "").toLowerCase() === "embed";
const indexTable = embed ? "card_embeddings" : "card_image_hashes";

// card name without "(Reverse Cosmos Holo)" / "[Surge Foil]" (vision.ts baseName)
const BASE_NAME = `lower(regexp_replace(regexp_replace(c.name, '\\s*\\([^)]*\\)', '', 'g'), '\\s*\\[[^]]*\\]', '', 'g'))`;
type Card = { id: number; name: string; number: string | null; set_name: string; game: string; image: string };
const cards = (await query(
  `WITH twin AS (
     SELECT c.id FROM cards c JOIN sets s ON s.id=c.set_id
     WHERE $5::boolean AND c.number IS NOT NULL
       AND (s.game_id, c.number, ${BASE_NAME}) IN (
         SELECT s.game_id, c.number, ${BASE_NAME} FROM cards c JOIN sets s ON s.id=c.set_id
         WHERE c.number IS NOT NULL GROUP BY 1, 2, 3 HAVING count(*) > 1))
   SELECT id, name, number, set_name, game, image FROM (
     SELECT c.id::int id, c.name, c.number, s.name set_name, g.slug game, COALESCE(c.image_large, c.image_small) image,
            row_number() OVER (PARTITION BY g.slug ORDER BY md5(c.id::text)) rn
     FROM cards c JOIN sets s ON s.id=c.set_id JOIN games g ON g.id=s.game_id
     WHERE EXISTS (SELECT 1 FROM ${indexTable} x WHERE x.card_id=c.id)
       AND c.id >= $1 AND ($2::boolean = false OR c.number IS NULL) AND ($3::text[] IS NULL OR g.slug = ANY($3::text[]))
       AND ($5::boolean = false OR c.id IN (SELECT id FROM twin))
   ) t WHERE rn <= $4 ORDER BY game, id`,
  [minId, numberless, games ?? null, perGame, twinsOnly]
)) as Card[];
console.log(`${cards.length} cards (${embed ? "embed" : "hash"} matcher), conditions ${conditions.join(", ")}${anyGame ? ", with and without the game chosen" : ""}`);

type Tally = { n: number; right: number; auto: number; autoWrong: number };
const tally = new Map<string, Tally>();
const wrong: string[] = [];
const misses: string[] = [];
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
      const kind = twinsOnly ? (/[([]/.test(card.name) ? " tagged" : " regular") : "";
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
      tally.set(k, t);
    }
  }
}
console.log("");
for (const [k, t] of [...tally].sort()) console.log(`${k.padEnd(34)} right ${String(t.right).padStart(3)}/${t.n}  auto-matched ${String(t.auto).padStart(3)}  WRONG auto ${t.autoWrong}`);
const all = [...tally.values()].reduce((a, t) => ({ n: a.n + t.n, right: a.right + t.right, auto: a.auto + t.auto, autoWrong: a.autoWrong + t.autoWrong }), { n: 0, right: 0, auto: 0, autoWrong: 0 });
console.log(`TOTAL right ${all.right}/${all.n}, auto-matched ${all.auto}, WRONG auto-matches ${all.autoWrong}`);
if (wrong.length) console.log("\nWrong auto-matches:\n  " + wrong.join("\n  "));
if (misses.length) console.log(`\nSent to review with another card on top (${misses.length}):\n  ` + misses.slice(0, 40).join("\n  "));
await close();
