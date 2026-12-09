// Re-pick every card's default printing (see resetDefaultPrintings in
// src/app/catalog-import.ts): plain before Reverse Holo, Unlimited before 1st
// Edition, a priced printing before an unpriced one. The scanner and the card
// pages use the default when a photo or a pasted line doesn't name a printing.
// Dry run unless --yes:
//
//   npm run fix:default-printings            # what would move, by finish
//   npm run fix:default-printings -- --yes   # apply

import { close } from "../pg.ts";
import { resetDefaultPrintings } from "../app/catalog-import.ts";

const yes = process.argv.includes("--yes");
try {
  const t0 = Date.now();
  const r = await resetDefaultPrintings({ dryRun: !yes });
  const total = r.changes.reduce((n, c) => n + c.cards, 0);
  console.log(`Cards whose default printing ${r.applied ? "moved" : "would move"}: ${total}`);
  for (const c of r.changes) console.log(`  ${String(c.cards).padStart(7)}  ${c.from} -> ${c.to}`);
  if (r.applied) console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
  else if (total) console.log("Dry run: nothing changed. Re-run with --yes to apply.");
} finally {
  await close();
}
