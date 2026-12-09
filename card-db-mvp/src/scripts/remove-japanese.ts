// Delete every Japanese card from the catalog (see removeJapaneseCards in
// src/app/catalog-import.ts). Dry run unless --yes:
//
//   npm run remove:japanese            # counts only
//   npm run remove:japanese -- --yes   # delete, then restart the server
//
// Restart the server afterwards: its in-memory photo-matching index still holds
// the deleted cards until it reloads.

import { close } from "../pg.ts";
import { removeJapaneseCards } from "../app/catalog-import.ts";

const yes = process.argv.includes("--yes");
try {
  const t0 = Date.now();
  const r = await removeJapaneseCards({ dryRun: !yes });
  console.log(r.game ? `Japanese Pokémon game: ${r.game.sets} sets, ${r.game.cards} cards` : "Japanese Pokémon game: already gone");
  console.log(`Japanese printings in English catalogs: ${Object.entries(r.printings).map(([g, n]) => `${g} ${n}`).join(", ") || "none"}`);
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
