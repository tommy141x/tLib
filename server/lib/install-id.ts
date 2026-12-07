/**
 * The per-install id, resolved from tLib's own `data.json`.
 *
 * The id itself — what it is, what it is not, why it is on every tWeb-bound
 * request and why deleting it is not an opt-out — is documented once, in
 * `shared/ts/install-id.ts`. This file is only the storage half.
 *
 * WHY IT IS NOT WRITTEN THROUGH `tlib.jsonstore`
 *
 * `tlib.jsonstore` is the module that owns a resource's `data.json`, and it is
 * the right answer for every Lua consumer. It is also **Lua**, in tLib's shared
 * VM, and the id has to be resolvable from the NODE bundle — that is where every
 * request is built (`shared/ts/marketplace/catalogue.ts`), and the request path
 * cannot wait on a round trip into another VM for a header.
 *
 * So this is a direct read-modify-write. It is safe because **tLib's own
 * `data.json` has exactly one writer, and it is this file** — `tlib.jsonstore`,
 * `CreateServerSettings` and `CreateDiscovery` all write the *invoking*
 * resource's document, tDetector's or tLS's, never tLib's.
 *
 * IF THAT EVER CHANGES, it still holds, but only because this write MERGES:
 * it re-reads the whole document, sets one key and writes it back. Do not
 * simplify it into a plain write of `{ installId }`. The failure is silent and
 * total: every other section gone, and only a restart shows it.
 *
 * MINTED ON DEMAND, NOT ON CONSENT: the id is on marketplace browse, on the
 * version check and on community-configs, all of which run regardless of
 * `tlib_telemetry`, and the first of those mints it. The alternative is a fresh
 * random id per restart, which makes the only figure the id exists for — one
 * install making a thousand requests against a thousand installs making one —
 * silently wrong.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  INSTALL_ID_DATA_FILE,
  INSTALL_ID_KEY,
  isInstallId,
  mintInstallId,
} from "../../shared/ts/install-id";
// `telemetry/fivem.ts`, not one of the other three copies: it's the one that
// resolves globals lazily, needed since this module is reachable from the
// header builders before `onResourceStart`.
import { fGetCurrentResourceName, fGetResourcePath } from "./telemetry/fivem";

/** Memoised after the first successful resolve. `""` is never cached. */
const cached = new Map<string, string>();

function dataFile(): string | null {
  try {
    const root = fGetResourcePath(fGetCurrentResourceName());
    return root ? path.join(root, INSTALL_ID_DATA_FILE) : null;
  } catch {
    return null;
  }
}

/**
 * The whole document, or `{}`.
 *
 * An unparseable `data.json` answers `{}` for READING and is handled as a
 * refusal to WRITE below — the same split `tlib.jsonstore` makes, and for its
 * reason: a reader that returns empty is right, and a writer that treats empty
 * as "brand new install" would put a one-key document over the owner's
 * configuration.
 */
function readDocument(target: string): { doc: Record<string, unknown>; parseable: boolean } {
  try {
    if (!fs.existsSync(target)) return { doc: {}, parseable: true };
    const raw = fs.readFileSync(target, "utf8");
    if (raw.trim() === "") return { doc: {}, parseable: true };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { doc: {}, parseable: false };
    }
    return { doc: parsed as Record<string, unknown>, parseable: true };
  } catch {
    return { doc: {}, parseable: false };
  }
}

/** One value from tLib's `data.json`, or `undefined`. */
export function dataValue(key: string): unknown {
  const target = dataFile();
  return target ? readDocument(target).doc[key] : undefined;
}

/** Set one value, keeping the rest. `false` when the file cannot be safely written. */
export function setDataValue(key: string, value: unknown): boolean {
  const target = dataFile();
  if (!target) return false;
  const { doc, parseable } = readDocument(target);
  // No write over a document that did not parse. The id is worth less than
  // somebody's configuration, and a file a text editor broke is still fixable
  // by hand until something overwrites it.
  if (!parseable) return false;
  try {
    doc[key] = value;
    fs.writeFileSync(target, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * The id, minting and persisting one on the first call that finds none.
 * Diagnostics asks for its own key, so a report cannot be matched to the
 * marketplace requests that carry the other one.
 *
 * Answers `""` rather than a fabricated id when the document cannot be read or
 * written — and the direction matters. A fresh random id per boot would look
 * like a brand-new install every time, and the one thing the id exists for —
 * telling one install making a thousand requests from a thousand installs
 * making one — would be silently wrong. An absent header is a state tWeb
 * handles.
 */
export function installId(key: string = INSTALL_ID_KEY): string {
  const memo = cached.get(key);
  if (memo) return memo;

  const existing = dataValue(key);
  if (isInstallId(existing)) {
    cached.set(key, existing);
    return existing;
  }

  const minted = mintInstallId();
  if (!setDataValue(key, minted)) return "";
  cached.set(key, minted);
  return minted;
}

/** Tests only. */
export function resetInstallIdCache(): void {
  cached.clear();
}
