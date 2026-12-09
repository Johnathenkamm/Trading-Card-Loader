// Catalog importer: grow the card catalog straight into Postgres from TCGCSV,
// the free daily mirror of TCGplayer's catalog (tcgcsv.com; research report
// §4). One source for every game the client sells — Pokémon (category 3) and
// One Piece (category 68) first — with the same product ids that
// `sync:tcgcsv` prices against, so a card imported here is priced on the next
// daily sync and photo-identifiable as soon as the hash index catches up.
//
// Why not the seed script: `npm run seed` builds a SQLite file from
// pokemontcg.io/Scryfall and `pg:migrate` TRUNCATES every table — including
// members and inventory — to copy it in. That was fine for a demo catalog of
// three sets; it cannot grow a live site. This importer is incremental and
// idempotent (upserts by TCGplayer product id / group id), touches only the
// catalog tables, and runs in-process so the owner console can trigger it on
// Railway (where no shell reaches the database) — /admin/catalog — or via
// `npm run import:catalog -- pokemon|onepiece|all [--force] [--groups=id,id]`.
//
// Per group (= set): products with a "Number" extended field are singles, and
// so are numberless ones that carry a rarity or card type (isCatalogSingle);
// sealed products (boxes, packs, decks) and code cards are skipped, and so are
// foreign-language printings (isForeignPrinting). Each single becomes a
// card, each price sub-type (Normal / Holofoil / Reverse Holofoil / Foil …)
// a variant, and today's market/low/mid/high prices land as price_points
// exactly the way sync:tcgcsv writes them. Parallel / alternate-art One Piece
// printings are separate TCGplayer products sharing a collector number; they
// stay separate cards (name carries the "(Parallel)" suffix).

import { query, one, tx } from "../pg.ts";
import { slugify, numberSort, sleep } from "../util.ts";
import { buildHashIndex, ensureHashIndexSchema } from "./hashindex.ts";
import { buildEmbedIndex, embedIndexCoverage } from "./embedindex.ts";

const BASE = process.env.TCGCSV_BASE ?? "https://tcgcsv.com/tcgplayer";

export type CatalogGame = {
  slug: string;
  name: string;
  category: number;
  sort: number;
  /** Printed language of every card in the category (card_variants.language); default EN. */
  language?: string;
};
// English only (Dec 2026): every user is an English speaker, so the Japanese
// Pokémon catalog (TCGplayer category 85) was removed, and the Japanese twins
// it held were the main source of wrong photo matches.
export const CATALOG_GAMES: Record<string, CatalogGame> = {
  pokemon: { slug: "pokemon", name: "Pokemon", category: 3, sort: 0 },
  onepiece: { slug: "onepiece", name: "One Piece Card Game", category: 68, sort: 1 },
  mtg: { slug: "mtg", name: "Magic: The Gathering", category: 1, sort: 2 },
};

/**
 * A Japanese printing listed inside an English category: "Abrade (JP Alternate
 * Art)", "Dinosaur Token [JP Exclusive]", "Forest (301) - JP Full Art",
 * "Bartholomew Kuma (Japanese Version 3rd Anniversary Set)", "Goblin Mutant
 * (Hobby Japan Reprint)". Matched on the marker in brackets (or the " - JP"
 * suffix) so card names themselves never trip it.
 */
export const JAPANESE_PRINTING = /[([][^)\]]*\b(japanese|japan|jp|jpn)\b[^)\]]*[)\]]|\s-\s*JP\b/i;
/** Other foreign-language printings: "Abomination (French)", "Pikachu (Polish)". */
const OTHER_LANGUAGE_PRINTING = /[([][^)\]]*\b(french|german|italian|spanish|portuguese|russian|korean|chinese|polish|dutch|swedish|danish|norwegian|finnish|czech|hungarian|greek|turkish|thai|indonesian)\b[^)\]]*[)\]]/i;
/** TCGplayer groups that hold only foreign-language cards (Magic). */
export const FOREIGN_GROUP =/\(foreign (black|white) border\)|^renaissance$|^rinascimento$/i;

export function isForeignPrinting(productName: string): boolean {
  return JAPANESE_PRINTING.test(productName) || OTHER_LANGUAGE_PRINTING.test(productName);
}

/**
 * Is this TCGplayer product a physical single card? Anything with a collector
 * number is. So is a card printed without one: all of Magic from Alpha to
 * Weatherlight (and the Revised duals), One Piece DON!! cards, Pokémon basic
 * energies, jumbo and trophy cards. Those still carry a Rarity or a card type,
 * which sealed products (boxes, packs, decks) never do. Code cards (Pokémon TCG
 * Live, MTG Arena) carry card fields too but aren't physical cards.
 */
export function isCatalogSingle(p: TcgProduct): boolean {
  if (/\bcode card\b/i.test(p.name) || /code card/i.test(ext(p, "Rarity") ?? "")) return false;
  if (ext(p, "Number")) return true;
  return !!(ext(p, "Rarity") || ext(p, "CardType") || ext(p, "Card Type"));
}

// TCGCSV subTypeName -> our finish vocabulary (mirrors sync-tcgcsv.ts).
const SUBTYPE_FINISH: Record<string, { finish: string; label: string }> = {
  normal: { finish: "normal", label: "Normal" },
  holofoil: { finish: "holofoil", label: "Holo" },
  "reverse holofoil": { finish: "reverse_holofoil", label: "Reverse Holo" },
  "1st edition": { finish: "1st_edition", label: "1st Edition" },
  "1st edition normal": { finish: "1st_edition", label: "1st Edition" },
  "1st edition holofoil": { finish: "1st_edition_holofoil", label: "1st Edition Holo" },
  unlimited: { finish: "unlimited", label: "Unlimited" },
  "unlimited holofoil": { finish: "unlimited_holofoil", label: "Unlimited Holo" },
  foil: { finish: "foil", label: "Foil" },
  etched: { finish: "etched", label: "Etched Foil" },
  "foil etched": { finish: "etched", label: "Etched Foil" },
};
/**
 * Which printing a card defaults to when a photo or a pasted line doesn't say
 * (the scanner and the card page price that one): the one most people hold —
 * plain before Reverse Holo, Unlimited before 1st Edition — among the printings
 * that have a market price. Reverse Holo first priced every common at roughly
 * twice its plain price (Dec 2026 live test).
 */
export const FINISH_RANK = ["normal", "unlimited", "holofoil", "unlimited_holofoil", "reverse_holofoil", "foil", "1st_edition", "1st_edition_holofoil", "etched"];
const finishRank = (finish: string): number => {
  const i = FINISH_RANK.indexOf(finish);
  return i < 0 ? FINISH_RANK.length : i;
};
/** The default printing among a card's variants: priced first, then FINISH_RANK, then oldest row. */
export function bestDefault<T extends { id: number; finish: string }>(variants: T[], priced: (v: T) => boolean): T | undefined {
  return [...variants].sort((a, b) => Number(priced(b)) - Number(priced(a)) || finishRank(a.finish) - finishRank(b.finish) || Number(a.id) - Number(b.id))[0];
}

type TcgGroup = { groupId: number; name: string; abbreviation?: string; publishedOn?: string };
type TcgProduct = { productId: number; name: string; cleanName?: string; imageUrl?: string; url?: string; extendedData?: Array<{ name: string; value: string }> };
type TcgPrice = { productId: number; marketPrice: number | null; lowPrice: number | null; midPrice: number | null; highPrice: number | null; subTypeName: string };

// tcgcsv.com drops connections mid-transfer fairly often — retry hard.
async function fetchJson(url: string): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90_000), headers: { "User-Agent": "CardIndex/0.1 (catalog import)", Accept: "application/json" } });
      if (res.status === 404) throw Object.assign(new Error(`404 for ${url}`), { permanent: true });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err: any) {
      if (err?.permanent) throw err;
      lastErr = err;
      await sleep(800 * attempt);
    }
  }
  throw lastErr;
}
const results = (payload: any): any[] => (Array.isArray(payload) ? payload : payload?.results ?? []);
const ext = (p: TcgProduct, name: string): string | null => p.extendedData?.find((d) => d.name === name)?.value ?? null;
const today = () => new Date().toISOString().slice(0, 10);

/** TCGplayer's CDN serves the same product image at several widths; 200w is what TCGCSV lists. */
function imageUrls(p: TcgProduct): { small: string | null; large: string | null } {
  const u = p.imageUrl ?? null;
  if (!u) return { small: null, large: null };
  return { small: u, large: u.replace(/_200w\.jpg$/i, "_400w.jpg") };
}

/**
 * "Pikachu - 025/185" -> "Pikachu"; "Pikachu - 025/165 (Poke Ball Pattern)" ->
 * "Pikachu (Poke Ball Pattern)" (TCGplayer repeats the number before a
 * printing suffix on Poké Ball / Master Ball / alt-art products).
 */
export function cleanCardName(name: string, number: string | null): string {
  let n = name.trim();
  if (number) n = n.replace(new RegExp(`\\s*[-–]\\s*${number.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?=\\s*(\\(|$))`, "i"), "");
  return n.trim() || name.trim();
}

async function ensureCatalogSchema(): Promise<void> {
  await query("ALTER TABLE sets  ADD COLUMN IF NOT EXISTS tcgplayer_group_id integer");
  await query("ALTER TABLE cards ADD COLUMN IF NOT EXISTS tcgplayer_product_id bigint");
  await query("ALTER TABLE cards ADD COLUMN IF NOT EXISTS tcgplayer_url text");
  await query("CREATE INDEX IF NOT EXISTS idx_cards_tcg_product ON cards(tcgplayer_product_id)");
  await query("CREATE INDEX IF NOT EXISTS idx_sets_tcg_group ON sets(tcgplayer_group_id)");
  await query(`CREATE TABLE IF NOT EXISTS meta (key text PRIMARY KEY, value text NOT NULL)`);
}

async function ensureGame(g: CatalogGame): Promise<number> {
  const row = await one<{ id: number }>("SELECT id FROM games WHERE slug=$1", [g.slug]);
  if (row) return row.id;
  const ins = await one<{ id: number }>("INSERT INTO games (slug, name, sort) VALUES ($1,$2,$3) RETURNING id", [g.slug, g.name, g.sort]);
  return ins!.id;
}

async function uniqueSetSlug(base: string, groupId: number): Promise<string> {
  const taken = await one<{ id: number }>("SELECT id FROM sets WHERE slug=$1", [base]);
  return taken ? `${base}-${groupId}` : base;
}

/** Find or create the set row for a TCGplayer group. Existing sets seeded from other providers are adopted via their cached group id. */
async function upsertSet(gameId: number, gameName: string, g: TcgGroup, singles: number): Promise<{ id: number; name: string; adopted: boolean }> {
  const existing = await one<{ id: number; name: string }>("SELECT id, name FROM sets WHERE tcgplayer_group_id=$1", [g.groupId]);
  const release = g.publishedOn ? g.publishedOn.slice(0, 10) : null;
  if (existing) {
    await query("UPDATE sets SET card_count=GREATEST(card_count,$1), release_date=COALESCE(release_date,$2), code=COALESCE(code,$3) WHERE id=$4", [singles, release, g.abbreviation ?? null, existing.id]);
    return { id: existing.id, name: existing.name, adopted: true };
  }
  const slug = await uniqueSetSlug(slugify(`${g.name}-${g.abbreviation || gameName}`) || `set-${g.groupId}`, g.groupId);
  const ins = await one<{ id: number }>(
    `INSERT INTO sets (game_id, slug, name, code, release_date, card_count, image_url, external_id, tcgplayer_group_id)
     VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8) RETURNING id`,
    [gameId, slug, g.name, g.abbreviation ?? null, release, singles, `tcg:${g.groupId}`, g.groupId]
  );
  return { id: ins!.id, name: g.name, adopted: false };
}

export type ImportProgress = {
  running: boolean;
  game: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  groupsTotal: number;
  groupsDone: number;
  current: string | null;
  sets: number;
  cardsAdded: number;
  cardsUpdated: number;
  variants: number;
  prices: number;
  skipped: number;
  errors: number;
  log: string[];
  error: string | null;
};

const fresh = (): ImportProgress => ({
  running: false, game: null, startedAt: null, finishedAt: null, groupsTotal: 0, groupsDone: 0, current: null,
  sets: 0, cardsAdded: 0, cardsUpdated: 0, variants: 0, prices: 0, skipped: 0, errors: 0, log: [], error: null,
});
let progress: ImportProgress = fresh();
export function catalogImportProgress(): ImportProgress {
  return progress;
}
function note(line: string, log?: (l: string) => void) {
  progress.log.push(line);
  if (progress.log.length > 60) progress.log.splice(0, progress.log.length - 60);
  log?.(line);
}

export type ImportOptions = {
  force?: boolean; // re-import groups already recorded in meta
  groups?: number[]; // only these TCGplayer group ids
  log?: (line: string) => void;
  hashAfter?: boolean; // build the photo-ID index when done (default true)
};

/** Import (or refresh) one game's catalog from TCGCSV. Resolves when the import is complete. */
export async function importGame(slug: string, opts: ImportOptions = {}): Promise<ImportProgress> {
  const g = CATALOG_GAMES[slug];
  if (!g) throw new Error(`Unknown game "${slug}" — one of ${Object.keys(CATALOG_GAMES).join(", ")}`);
  if (progress.running) throw new Error(`An import is already running (${progress.game}).`);
  progress = { ...fresh(), running: true, game: slug, startedAt: new Date().toISOString() };
  const log = opts.log;
  try {
    await ensureCatalogSchema();
    const gameId = await ensureGame(g);
    const groupsAll = results(await fetchJson(`${BASE}/${g.category}/groups`)) as TcgGroup[];
    const groups = opts.groups?.length ? groupsAll.filter((x) => opts.groups!.includes(x.groupId)) : groupsAll;
    progress.groupsTotal = groups.length;
    note(`${g.name}: ${groups.length} TCGplayer groups (sets) to look at${opts.force ? " — forced refresh" : ""}`, log);
    const day = today();

    for (const grp of groups) {
      progress.current = grp.name;
      try {
        const metaKey = `catalog:tcgcsv:${grp.groupId}`;
        const seen = await one<{ value: string }>("SELECT value FROM meta WHERE key=$1", [metaKey]);
        if ((seen && !opts.force) || FOREIGN_GROUP.test(grp.name.trim())) {
          progress.skipped++;
          progress.groupsDone++;
          continue;
        }
        const [productsRaw, pricesRaw] = await Promise.all([fetchJson(`${BASE}/${g.category}/${grp.groupId}/products`), fetchJson(`${BASE}/${g.category}/${grp.groupId}/prices`)]);
        const singles = (results(productsRaw) as TcgProduct[]).filter((p) => isCatalogSingle(p) && !isForeignPrinting(p.name));
        if (!singles.length) {
          await query("INSERT INTO meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [metaKey, JSON.stringify({ singles: 0, at: day })]);
          progress.groupsDone++;
          continue; // sealed-only group (boxes, accessories)
        }
        const priceByProduct = new Map<number, TcgPrice[]>();
        for (const pr of results(pricesRaw) as TcgPrice[]) {
          const arr = priceByProduct.get(pr.productId) ?? [];
          arr.push(pr);
          priceByProduct.set(pr.productId, arr);
        }

        const set = await upsertSet(gameId, g.name, grp, singles.length);
        if (!set.adopted) progress.sets++;
        let added = 0, updated = 0;

        for (const p of singles) {
          const number = ext(p, "Number");
          const name = cleanCardName(p.name, number);
          const rarity = ext(p, "Rarity");
          const img = imageUrls(p);
          const searchText = [name, set.name, number, g.name, rarity].filter(Boolean).join(" ").toLowerCase();
          const cardSlug = slugify(`${name}-${number ?? ""}`) || slugify(name) || `card-${p.productId}`;

          let card = await one<{ id: number; image_small: string | null }>("SELECT id, image_small FROM cards WHERE tcgplayer_product_id=$1", [p.productId]);
          if (!card && set.adopted) {
            // a set seeded from another provider: adopt its card by collector number + name
            const ns = numberSort(number);
            const cands = (await query("SELECT id, name, image_small FROM cards WHERE set_id=$1 AND number_sort=$2 AND tcgplayer_product_id IS NULL", [set.id, ns])) as Array<{ id: number; name: string; image_small: string | null }>;
            const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
            const hit = cands.find((c) => key(c.name) === key(name)) ?? (cands.length === 1 ? cands[0] : undefined);
            if (hit) card = { id: hit.id, image_small: hit.image_small };
          }
          if (card) {
            // keep a higher-quality provider image when one is already there
            const keepImg = !!card.image_small && !/tcgplayer-cdn\.tcgplayer\.com/.test(card.image_small);
            await query(
              `UPDATE cards SET name=$1, number=$2, number_sort=$3, rarity=COALESCE($4, rarity), search_text=$5,
                 image_small=CASE WHEN $6 THEN image_small ELSE $7 END, image_large=CASE WHEN $6 THEN image_large ELSE $8 END,
                 tcgplayer_product_id=$9, tcgplayer_url=$10, external_id=COALESCE(external_id,$11)
               WHERE id=$12`,
              [name, number, numberSort(number), rarity, searchText, keepImg, img.small, img.large, p.productId, p.url ?? null, `tcg:${p.productId}`, card.id]
            );
            updated++;
          } else {
            const ins = await one<{ id: number }>(
              `INSERT INTO cards (set_id, slug, name, number, number_sort, rarity, artist, image_small, image_large, external_id, search_text, tcgplayer_product_id, tcgplayer_url)
               VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8,$9,$10,$11,$12) RETURNING id`,
              [set.id, cardSlug, name, number, numberSort(number), rarity, img.small, img.large, `tcg:${p.productId}`, searchText, p.productId, p.url ?? null]
            );
            card = { id: ins!.id, image_small: img.small };
            added++;
          }

          // variants + today's prices, one per TCGplayer price sub-type
          const prices = (priceByProduct.get(p.productId) ?? []).filter((pr) => pr.marketPrice != null || pr.midPrice != null);
          const subtypes = prices.length ? prices : [{ productId: p.productId, subTypeName: "Normal", marketPrice: null, lowPrice: null, midPrice: null, highPrice: null } as TcgPrice];
          const variants = (await query("SELECT id, finish, is_default FROM card_variants WHERE card_id=$1", [card.id])) as Array<{ id: number; finish: string; is_default: boolean }>;
          for (const pr of subtypes) {
            const key = pr.subTypeName.trim().toLowerCase();
            const mapped = SUBTYPE_FINISH[key] ?? { finish: key.replace(/[^a-z0-9]+/g, "_"), label: pr.subTypeName.trim() };
            let v = variants.find((x) => x.finish === mapped.finish);
            if (!v) {
              const created = await one<{ id: number }>(
                `INSERT INTO card_variants (card_id, finish, finish_label, language, tcgplayer_id, is_default) VALUES ($1,$2,$3,$4,$5,false) RETURNING id`,
                [card.id, mapped.finish, mapped.label, g.language ?? "EN", String(p.productId)]
              );
              v = { id: created!.id, finish: mapped.finish, is_default: false };
              variants.push(v);
              progress.variants++;
            }
            if (pr.marketPrice == null) continue;
            const cents = Math.round(pr.marketPrice * 100);
            const ref = `${p.productId}:${pr.subTypeName}`;
            await query(
              `DELETE FROM price_points WHERE variant_id=$1 AND source='tcgplayer' AND observed_on=$2 AND kind IN ('market','history','market_low','market_mid','market_high')`,
              [v.id, day]
            );
            await query(
              `INSERT INTO price_points (variant_id, source, kind, currency, price_cents, observed_on, is_demo, external_ref)
               VALUES ($1,'tcgplayer','market','USD',$2,$3,false,$4), ($1,'tcgplayer','history','USD',$2,$3,false,$4)`,
              [v.id, cents, day, ref]
            );
            for (const [kind, dollars] of [["market_low", pr.lowPrice], ["market_mid", pr.midPrice], ["market_high", pr.highPrice]] as Array<[string, number | null]>) {
              if (dollars == null) continue;
              await query(
                `INSERT INTO price_points (variant_id, source, kind, currency, price_cents, observed_on, is_demo, external_ref) VALUES ($1,'tcgplayer',$2,'USD',$3,$4,false,$5)`,
                [v.id, kind, Math.round(dollars * 100), day, ref]
              );
            }
            await query("DELETE FROM price_points WHERE variant_id=$1 AND kind='market' AND is_demo=true AND grade IS NULL", [v.id]);
            progress.prices++;
          }
          // a card needs one default printing (bestDefault): moved when a better one appears or loses its price
          const pricedFinishes = new Set(
            prices.filter((pr) => pr.marketPrice != null).map((pr) => (SUBTYPE_FINISH[pr.subTypeName.trim().toLowerCase()]?.finish ?? pr.subTypeName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_")))
          );
          const best = bestDefault(variants, (x) => pricedFinishes.has(x.finish));
          if (best && (!best.is_default || variants.filter((x) => x.is_default).length !== 1)) {
            await query("UPDATE card_variants SET is_default = (id = $2) WHERE card_id=$1", [card.id, best.id]);
            for (const x of variants) x.is_default = x.id === best.id;
          }
        }

        await query("INSERT INTO meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [metaKey, JSON.stringify({ singles: singles.length, at: day })]);
        progress.cardsAdded += added;
        progress.cardsUpdated += updated;
        note(`  ✓ ${grp.name}: ${singles.length} singles (${added} new, ${updated} updated)`, log);
      } catch (err: any) {
        progress.errors++;
        note(`  ! ${grp.name}: ${err?.message ?? err}`, log);
      }
      progress.groupsDone++;
      await sleep(120); // be polite to the mirror
    }

    await query("INSERT INTO meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [`catalog_import_${slug}`, new Date().toISOString()]);
    note(`${g.name} done: ${progress.sets} new sets, ${progress.cardsAdded} new cards, ${progress.cardsUpdated} updated, ${progress.variants} new variants, ${progress.prices} prices, ${progress.skipped} groups skipped (already imported), ${progress.errors} errors.`, log);

    if (opts.hashAfter !== false && progress.cardsAdded > 0) {
      progress.current = "photo-ID index";
      note("Building the photo-ID index for the new cards…", log);
      const h = await buildHashIndex({ log: (l) => note("  " + l, log) });
      note(`Photo-ID index: ${h.hashed}/${h.cards} cards covered (${h.failed} failed, ${h.missing} with no image at the source).`, log);
      if ((process.env.VISION_PROVIDER ?? "").toLowerCase() === "embed") {
        progress.current = "photo-ID embeddings";
        note("Embedding the new cards for photo matching…", log);
        const e = await buildEmbedIndex({ games: [slug], log: (l) => note("  " + l, log) });
        note(`Embedding index: ${e.done} embedded (${e.failed} failed).`, log);
      }
    }
  } catch (err: any) {
    progress.error = err?.message ?? String(err);
    note(`Import failed: ${progress.error}`, log);
  } finally {
    progress.running = false;
    progress.current = null;
    progress.finishedAt = new Date().toISOString();
  }
  return progress;
}

export type ForeignRemoval = {
  /** the old Japanese Pokémon game (slug pokemon-jp), if it is still there */
  game: { sets: number; cards: number } | null;
  /** foreign-language printings inside the English categories, by "game | set" */
  printings: Record<string, number>;
  cards: number;
  /** sets left with no cards afterwards (Foreign Black/White Border…): deleted too */
  emptiedSets: string[];
  /** scans matched to one of them: they go back to "needs review" */
  scansUnmatched: number;
  /** member rows (collection, wishlist, inventory…) that would block the delete */
  blocked: Array<{ table: string; column: string; rows: number }>;
  deleted: boolean;
};

/**
 * Delete every non-English card: the Japanese Pokémon game imported in Oct
 * 2026 (TCGplayer category 85), the foreign-language printings TCGplayer lists
 * inside the English categories (isForeignPrinting: "(JP Alternate Art)",
 * "(French) - …", "(Italian)") and the cards of foreign-only groups
 * (FOREIGN_GROUP: Foreign Black/White Border). Sets left empty go too. Variants,
 * prices and both photo-ID indexes go with the cards (ON DELETE CASCADE); a scan
 * matched to one falls back to "needs review" (scan_items.matched_* are ON
 * DELETE SET NULL). Nothing is deleted while a member's collection, wishlist or
 * inventory row points at one of the cards. A running server keeps its
 * in-memory embedding index until it restarts, so restart it after a real run.
 */
export async function removeForeignCards(opts: { dryRun?: boolean } = {}): Promise<ForeignRemoval> {
  const game = await one<{ id: number }>("SELECT id FROM games WHERE slug='pokemon-jp'");
  const gameCards = game ? ((await query("SELECT c.id FROM cards c JOIN sets s ON s.id=c.set_id WHERE s.game_id=$1", [game.id])) as Array<{ id: number }>).map((r) => Number(r.id)) : [];
  const gameSets = game ? ((await query("SELECT tcgplayer_group_id FROM sets WHERE game_id=$1", [game.id])) as Array<{ tcgplayer_group_id: number | null }>) : [];
  // the broad SQL net, then the exact JS tests the importer uses
  const named = (await query(
    `SELECT c.id, c.name, c.set_id, s.name AS set_name, g.slug FROM cards c JOIN sets s ON s.id=c.set_id JOIN games g ON g.id=s.game_id
     WHERE g.slug <> 'pokemon-jp'
       AND (c.name ~* '(japan|\\mjpn?\\M|french|german|italian|spanish|portuguese|russian|korean|chinese|polish|dutch|swedish|danish|norwegian|finnish|czech|hungarian|greek|turkish|thai|indonesian)'
            OR s.name ~* '(foreign|renaissance|rinascimento)')`
  )) as Array<{ id: number; name: string; set_id: number; set_name: string; slug: string }>;
  const printing = named.filter((r) => isForeignPrinting(r.name) || FOREIGN_GROUP.test(r.set_name.trim()));
  const printings: Record<string, number> = {};
  for (const r of printing) printings[`${r.slug} | ${r.set_name}`] = (printings[`${r.slug} | ${r.set_name}`] ?? 0) + 1;
  const ids = [...gameCards, ...printing.map((r) => Number(r.id))];
  const touchedSets = [...new Set(printing.map((r) => Number(r.set_id)))];
  const emptied = touchedSets.length
    ? ((await query(
        `SELECT s.id, s.name FROM sets s WHERE s.id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.set_id=s.id AND NOT (c.id = ANY($2::bigint[])))`,
        [touchedSets, ids]
      )) as Array<{ id: number; name: string }>)
    : [];

  // Every column that references cards/card_variants without cascading (member data).
  const fks = (await query(
    `SELECT tc.table_name, kcu.column_name, ccu.table_name AS ref_table
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu ON kcu.constraint_name=tc.constraint_name AND kcu.table_schema=tc.table_schema
     JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name=tc.constraint_name AND ccu.table_schema=tc.table_schema
     JOIN information_schema.referential_constraints rc ON rc.constraint_name=tc.constraint_name AND rc.constraint_schema=tc.table_schema
     WHERE tc.constraint_type='FOREIGN KEY' AND tc.table_schema='public' AND ccu.table_name IN ('cards','card_variants')
       AND rc.delete_rule IN ('NO ACTION','RESTRICT')`
  )) as Array<{ table_name: string; column_name: string; ref_table: string }>;
  const blocked: ForeignRemoval["blocked"] = [];
  for (const f of fks) {
    const target = f.ref_table === "cards" ? "= ANY($1::bigint[])" : "IN (SELECT id FROM card_variants WHERE card_id = ANY($1::bigint[]))";
    const n = await one<{ n: number }>(`SELECT count(*)::int AS n FROM "${f.table_name}" WHERE "${f.column_name}" ${target}`, [ids]);
    if (n && n.n > 0) blocked.push({ table: f.table_name, column: f.column_name, rows: n.n });
  }
  const scans = await one<{ n: number }>("SELECT count(*)::int AS n FROM scan_items WHERE matched_card_id = ANY($1::bigint[])", [ids]).catch(() => ({ n: 0 }));

  const report: ForeignRemoval = {
    game: game ? { sets: gameSets.length, cards: gameCards.length } : null,
    printings, cards: ids.length, emptiedSets: emptied.map((s) => s.name), scansUnmatched: scans?.n ?? 0, blocked, deleted: false,
  };
  if (opts.dryRun || blocked.length || !ids.length) return report;

  await tx(async (c) => {
    const metaKeys = gameSets.filter((s) => s.tcgplayer_group_id != null).map((s) => `catalog:tcgcsv:${s.tcgplayer_group_id}`);
    await c.query("DELETE FROM meta WHERE key = ANY($1::text[]) OR key = 'catalog_import_pokemon-jp'", [metaKeys]);
    // their match is about to be nulled (ON DELETE SET NULL): back to the review queue
    if (report.scansUnmatched) await c.query("UPDATE scan_items SET status='needs_review' WHERE matched_card_id = ANY($1::bigint[]) AND status IN ('matched','approved')", [ids]);
    if (printing.length) await c.query("DELETE FROM cards WHERE id = ANY($1::bigint[])", [printing.map((r) => r.id)]);
    if (emptied.length) await c.query("DELETE FROM sets WHERE id = ANY($1::bigint[])", [emptied.map((s) => s.id)]);
    if (game) await c.query("DELETE FROM games WHERE id=$1", [game.id]); // cascades sets → cards → variants → prices
  });
  report.deleted = true;
  return report;
}

/**
 * Re-pick every card's default printing with today's rule (bestDefault: a
 * priced printing first, then FINISH_RANK). The importer keeps this up to date
 * for the cards it touches; this fixes the whole catalog at once. Scans and
 * inventory already matched keep the printing they were given. Returns the
 * moves as "from → to" counts.
 */
export async function resetDefaultPrintings(opts: { dryRun?: boolean } = {}): Promise<{ changes: Array<{ from: string; to: string; cards: number }>; applied: boolean }> {
  const ranked = `ranked AS (
    SELECT v.id, v.card_id, v.finish, row_number() OVER (
      PARTITION BY v.card_id
      ORDER BY EXISTS (SELECT 1 FROM price_points pp WHERE pp.variant_id = v.id AND pp.kind = 'market' AND NOT pp.is_demo) DESC,
               coalesce(array_position($1::text[], v.finish), 99), v.id) AS rn
    FROM card_variants v)`;
  const changes = (await query(
    `WITH ${ranked},
       cur AS (SELECT card_id, min(finish) AS finish, count(*) AS n FROM card_variants WHERE is_default GROUP BY card_id),
       nw AS (SELECT card_id, finish FROM ranked WHERE rn = 1)
     SELECT coalesce(cur.finish, '(none)') AS "from", nw.finish AS "to", count(*)::int AS cards
     FROM nw LEFT JOIN cur USING (card_id)
     WHERE cur.finish IS DISTINCT FROM nw.finish OR cur.n > 1
     GROUP BY 1, 2 ORDER BY 3 DESC`,
    [FINISH_RANK]
  )) as Array<{ from: string; to: string; cards: number }>;
  if (opts.dryRun || !changes.length) return { changes, applied: false };
  await query(
    `WITH ${ranked}
     UPDATE card_variants v SET is_default = (r.rn = 1) FROM ranked r WHERE r.id = v.id AND v.is_default IS DISTINCT FROM (r.rn = 1)`,
    [FINISH_RANK]
  );
  return { changes, applied: true };
}

/** Fire-and-forget for the owner console; progress is read back with catalogImportProgress(). */
export function startCatalogImport(slug: string, opts: ImportOptions = {}): void {
  if (progress.running) return;
  importGame(slug, { ...opts, log: opts.log ?? ((l) => console.log("  " + l)) }).catch((err) => console.error("catalog import:", err));
}

// `missing`: cards whose current image the host doesn't have (it answers
// 403/404, see hashindex.ts), so the photo-ID index can't cover them.
export type CatalogGameStats = { slug: string; name: string; sets: number; cards: number; hashed: number; missing: number; /** cards embedded for VISION_PROVIDER=embed; null when that matcher is off */ embedded: number | null; lastImport: string | null; inCatalog: boolean; importable: boolean };

/** Per-game counts for the owner console. Games without a row yet are listed as importable. */
export async function catalogStats(): Promise<CatalogGameStats[]> {
  await ensureCatalogSchema();
  await ensureHashIndexSchema();
  const rows = (await query(
    `SELECT g.slug, g.name,
            (SELECT COUNT(*)::int FROM sets s WHERE s.game_id=g.id) AS sets,
            (SELECT COUNT(*)::int FROM cards c JOIN sets s ON s.id=c.set_id WHERE s.game_id=g.id) AS cards,
            (SELECT COUNT(*)::int FROM card_image_hashes h JOIN cards c ON c.id=h.card_id JOIN sets s ON s.id=c.set_id WHERE s.game_id=g.id) AS hashed,
            (SELECT COUNT(*)::int FROM card_image_missing m JOIN cards c ON c.id=m.card_id JOIN sets s ON s.id=c.set_id
              WHERE s.game_id=g.id AND m.image_url = COALESCE(c.image_small, c.image_large)) AS missing
     FROM games g ORDER BY g.sort, g.name`
  ).catch(async () => query(
    `SELECT g.slug, g.name,
            (SELECT COUNT(*)::int FROM sets s WHERE s.game_id=g.id) AS sets,
            (SELECT COUNT(*)::int FROM cards c JOIN sets s ON s.id=c.set_id WHERE s.game_id=g.id) AS cards, 0 AS hashed, 0 AS missing
     FROM games g ORDER BY g.sort, g.name`
  ))) as Array<{ slug: string; name: string; sets: number; cards: number; hashed: number; missing: number }>;
  const meta = (await query("SELECT key, value FROM meta WHERE key LIKE 'catalog_import_%'")) as Array<{ key: string; value: string }>;
  const last = new Map(meta.map((m) => [m.key.replace("catalog_import_", ""), m.value]));
  const embedOn = (process.env.VISION_PROVIDER ?? "").toLowerCase() === "embed";
  const embedded = new Map(embedOn ? (await embedIndexCoverage().catch(() => [])).map((c) => [c.game, c.embedded]) : []);
  const out: CatalogGameStats[] = rows.map((r) => ({ ...r, embedded: embedOn ? (embedded.get(r.slug) ?? 0) : null, lastImport: last.get(r.slug) ?? null, inCatalog: true, importable: !!CATALOG_GAMES[r.slug] }));
  for (const g of Object.values(CATALOG_GAMES)) if (!out.some((r) => r.slug === g.slug)) out.push({ slug: g.slug, name: g.name, sets: 0, cards: 0, hashed: 0, missing: 0, embedded: embedOn ? 0 : null, lastImport: null, inCatalog: false, importable: true });
  return out;
}
