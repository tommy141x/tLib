/**
 * The two reports tLib writes itself, on the server: a script error read off the
 * console, and the once-a-day usage count.
 */

import {
  DIMENSION_CAPS,
  type DiagEvent,
  fnv1a,
  MAX_STACK_CHARS_SENT,
  pathSlug,
  slug,
  versionSlug,
} from "../../../shared/ts/telemetry/payload";
import { scrubReport } from "../../../shared/ts/telemetry/scrub";
import type { Declaration } from "./consent";
import {
  fGetConvar,
  fGetNumPlayerIndices,
  fGetNumResourceMetadata,
  fGetPlayerFromIndex,
  fGetPlayerName,
  fGetResourceMetadata,
  fGetResourceState,
} from "./fivem";

/** Convars whose value names the server or unlocks something. */
const PRIVATE_CONVARS = [
  "sv_hostname",
  "sv_projectName",
  "sv_projectDesc",
  "sv_licenseKey",
  "rcon_password",
  "steam_webApiKey",
  "mysql_connection_string",
  "locale",
  "tags",
];

/** Everything this server knows that must not appear in a report. */
export function knownPrivateValues(): string[] {
  const values = PRIVATE_CONVARS.map((name) => fGetConvar(name, ""));
  const count = fGetNumPlayerIndices();
  for (let i = 0; i < count; i += 1) {
    const player = fGetPlayerFromIndex(i);
    if (player) values.push(fGetPlayerName(player));
  }
  // `^1` colour codes are in the convar but not in what a script prints.
  return values.flatMap((v) => [v, v.replace(/\^[0-9]/g, "")]).filter((v) => v.trim().length >= 3);
}

/** `escrow_ignore` files are the owner's to edit, so their faults are theirs. */
function ownerEditable(resource: string, file: string): boolean {
  const count = fGetNumResourceMetadata(resource, "escrow_ignore");
  for (let i = 0; i < count; i += 1) {
    // The Enhanced server prints paths in lower case.
    const entry = fGetResourceMetadata(resource, "escrow_ignore", i).toLowerCase();
    if (!entry) continue;
    const star = entry.indexOf("*");
    const path = file.toLowerCase();
    if (star === -1 ? path === entry : path.startsWith(entry.slice(0, star))) return true;
  }
  return false;
}

/**
 * One `SCRIPT ERROR` block from the server console, or `null` when it is not
 * ours to collect. Frames from other resources are reduced to `@other` because
 * their names can be the community's own.
 */
export function consoleErrorEvent(
  resource: string,
  text: string,
  declaration: Declaration,
  known: readonly string[],
  at: number
): DiagEvent | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colour codes in console output.
  const plain = text.replace(/\^[0-9]|\u001b\[[0-9;]*m/g, "");
  const folder = resource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const own = new RegExp(`@${folder}/([\\w./-]+)(?::(\\d+))?`, "i");
  const top = own.exec(plain);
  if (top?.[1] && ownerEditable(resource, top[1])) return null;

  // Frames read `@folder/file` on one server build and `(folder/file` on the other,
  // and a renamed folder often carries the community's name.
  const anonymised = plain
    .replace(new RegExp(`(?<![\\w-])${folder}(?![\\w-])`, "gi"), declaration.product)
    .replace(/([@(])([^/\s()@:]+)\//g, (_all, lead: string, name: string) =>
      name === declaration.product ? `${lead}${name}/` : `${lead}other/`
    );
  const stack = scrubReport(anonymised, known).trim().slice(0, MAX_STACK_CHARS_SENT);
  if (!stack) return null;

  const location = top ? `${top[1]}${top[2] ? `:${top[2]}` : ""}` : "";
  return {
    event: "tlib.error_reported",
    at,
    dimensions: {
      resource: declaration.product,
      resourceVersion: versionSlug(declaration.version),
      surface: "server",
      errorKind: top?.[1]?.endsWith(".lua") ? "lua_error" : "unknown",
      errorCode: pathSlug(location || "script-error", DIMENSION_CAPS.errorCode),
      location: pathSlug(location),
      // Where it was raised, not what it said: a message that carries a value
      // would otherwise make every occurrence its own group.
      stackHash: fnv1a(`${declaration.product}|${location || stack.split("\n")[0]}`),
    },
    measures: {},
    stack,
  };
}

const FRAMEWORKS: Array<[resource: string, name: string]> = [
  ["qbx_core", "qbox"],
  ["qb-core", "qbcore"],
  ["es_extended", "esx"],
  ["ox_core", "ox"],
  ["ND_Core", "nd"],
];

export function framework(): string {
  return FRAMEWORKS.find(([r]) => fGetResourceState(r) === "started")?.[1] ?? "standalone";
}

export function playerBucket(players: number): string {
  if (players <= 0) return "0";
  if (players <= 8) return "1-8";
  if (players <= 32) return "9-32";
  if (players <= 64) return "33-64";
  if (players <= 128) return "65-128";
  return "129-plus";
}

export function usageEvent(declaration: Declaration, at: number): DiagEvent {
  const features = slug(declaration.features.join("."), DIMENSION_CAPS.location);
  return {
    event: "tlib.usage_reported",
    at,
    dimensions: {
      resource: declaration.product,
      resourceVersion: versionSlug(declaration.version),
      surface: "server",
      framework: framework(),
      playerBucket: playerBucket(fGetNumPlayerIndices()),
      ...(features ? { features } : {}),
    },
    measures: {},
  };
}
