#!/usr/bin/env bun
/**
 * deck-validate — Elgato's `streamdeck validate` over a resource's PUBLISHED
 * `.streamDeckPlugin`, not over the source folder whose `bin/` is untracked build
 * output. See `validatePublishedDeck` in deck-pack.ts for why.
 *
 *   bun run ../tLib/scripts/deck-validate.ts --id com.timmyg-studios.tradio
 *
 * Exit codes match deck-stale: 0 valid, 1 the validator rejected it, 2 the gate
 * could not run (no published bundle, or no plugin folder inside it), 3 bad usage.
 */

import { resolve } from "node:path";
import { validatePublishedDeck } from "../shared/ts/build/deck-pack.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};

const pluginId = flag("--id");
if (!pluginId) {
  console.error(
    "deck-validate: --id <plugin uuid> is required, e.g. --id com.timmyg-studios.tradio"
  );
  process.exit(3);
}

let valid: boolean;
try {
  valid = validatePublishedDeck({
    root: resolve(flag("--repo") ?? process.cwd()),
    pluginId,
    pluginDir: flag("--plugin-dir"),
    publicDir: flag("--public-dir"),
  });
} catch (e) {
  console.error(`deck-validate: CANNOT RUN — ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
if (!valid) {
  console.error("\ndeck-validate: FAILED");
  process.exit(1);
}
