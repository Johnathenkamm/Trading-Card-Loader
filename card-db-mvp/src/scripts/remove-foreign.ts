// Delete every non-English card from the catalog (see removeForeignCards in
// src/app/catalog-import.ts): the old Japanese Pokémon game, foreign-language
// printings inside the English categories, foreign-only Magic groups. Dry run
// unless --yes:
//
//   npm run remove:foreign            # counts only, per set
//   npm run remove:foreign -- --yes   # delete, then restart the server
//
// Restart the server afterwards: its in-memory photo-matching index still holds
// the deleted cards until it reloads.

import { close } from "../pg.ts";
import { removeForeignCards } from "../app/catalog-import.ts";

const yes = process.argv.includes("--yes");
try {
  const t0 = Date.now();
  const r = await removeForeignCards({ dryRun: !yes });
  console.log(r.game ? `Japanese Pokémon game: ${r.game.sets} sets, ${r.game.cards} cards` : "Japanese Pokémon game: already gone");
  const sets = Object.entries(r.printings).sort((a, b) => b[1] - a[1]);
  console.log(`Foreign-language printings in English catalogs: ${sets.reduce((a, [, n]) => a + n, 0)}`);
  for (const [k, n] of sets) console.log(`  ${String(n).padStart(5)}  ${k}`);
  if (r.emptiedSets.length) console.log(`Sets left empty (deleted too): ${r.emptiedSets.join("; ")}`);
  console.log(`Total cards: ${r.cards}; scans that go back to "needs review": ${r.scansUnmatched}`);
  if (r.blocked.length) {
    console.log("NOT deleted: member rows still point at these cards:");
    for (const b of r.blocked) console.log(`  ${b.table}.${b.column}: ${b.rows}`);
    process.exitCode = 1;
  } else if (r.deleted) {
    console.log(`Deleted in ${((Date.now() - t0) / 1000).toFixed(1)} s. Restart the server so photo matching drops them.`);
  } else if (!yes) {
    console.log("Dry run: nothing deleted. Re-run with --yes to delete.");
  }
} finally {
  await close();
}
