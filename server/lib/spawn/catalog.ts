/**
 * What may be spawned, by whom, with which arguments.
 *
 * THIS FILE IS THE SECURITY CONTROL. `add_unsafe_child_process_permission tLib`
 * is a grant to run anything; everything narrower is written down here, and
 * nothing outside this file can widen it. A caller names a program declared
 * below and never passes a path: tLib resolves it, requires it to be inside the
 * caller's own resource directory after `realpath`, builds the argv from the
 * declared shape, and execs with `shell: false`.
 *
 * The `author` rung is recorded and logged, NEVER consulted for the decision.
 * Design notes, including why nothing is SHA-256 pinned:
 * docs/internal/spawn-gate.md
 */

/** The two platforms FXServer ships for. */
export type Platform = "win32" | "linux";

/**
 * What one argument token is allowed to look like.
 */
export type ValueKind =
  | "path"
  | "int"
  | "port"
  | "loopback"
  | "loopbackAddress"
  | "word"
  | "email"
  | "secret"
  | "text";

export interface FlagSpec {
  /** Including the leading dashes, e.g. `--dir` or `-f`. */
  name: string;
  /**
   * `bare`   — the flag stands alone.
   * `value`  — a separate following token carries the value.
   * `inline` — `--name=value`.
   * `either` — both accepted.
   */
  form: "bare" | "value" | "inline" | "either";
  value?: ValueKind;
  /** Kept out of every log line. Used for the PocketBase superuser password. */
  redact?: boolean;
}

/**
 * One permitted way of invoking a program.
 */
export interface Invocation {
  /** For refusal messages and logs: `pocketbase serve`, not "invocation 2". */
  label: string;
  head: ({ lit: string } | { val: ValueKind; redact?: boolean })[];
  flags: FlagSpec[];
}

export interface Program {
  id: string;
  /**
   * Resource-relative candidate paths, first existing one wins.
   */
  paths: Record<Platform, string[]>;
  /**
   * Where a loadable backend lives, if the program has one. See gate.ts's
   * `loaderDir` handling for the cases and why an upstream glibc build needs it.
   */
  loaderDir?: string;
  /**
   * Resource-relative paths tLib puts in front of the caller's arguments.
   */
  prepend?: string[];
  /** Resource-relative working directories the caller may pick. `""` is the root. */
  cwd: string[];
  /** Environment variable names the caller may add. Values must be `path`-shaped. */
  env: string[];
  invocations: Invocation[];
  /**
   * Lowercase hex sha256, any one of which is accepted. Enforced when present.
   * Empty for every program today — see the header for why.
   */
  sha256?: string[];
}

export interface Caller {
  resource: string;
  /**
   * The `author` its fxmanifest is expected to declare.
   *
   * Defence in depth only. See rung 3 in the header: this is logged on a
   * mismatch and never gates anything.
   */
  author: string;
  programs: Program[];
}

// The first-party family. Hardcoded on purpose: this list is the grant, and it
// must not become operator configuration.

export const FAMILY: Caller[] = [
  {
    resource: "tDB",
    author: "TIMMYG Studios",
    programs: [
      {
        id: "pocketbase",
        // `.runtime/` is where tDB's fetch-runtime.ts puts the verified binary.
        paths: {
          win32: [".runtime/pocketbase-win.exe"],
          linux: [".runtime/pocketbase-linux"],
        },
        cwd: [""],
        env: [],
        invocations: [
          {
            label: "pocketbase serve",
            head: [{ lit: "serve" }],
            flags: [
              // Inline only, and loopback only: tDB reaches the outside world
              // through tLib's router, never by binding another address.
              { name: "--http", form: "inline", value: "loopbackAddress" },
              { name: "--dir", form: "either", value: "path" },
              { name: "--publicDir", form: "either", value: "path" },
              { name: "--migrationsDir", form: "either", value: "path" },
              { name: "--hooksDir", form: "either", value: "path" },
              { name: "--dev", form: "bare" },
              { name: "--automigrate", form: "inline", value: "word" },
            ],
          },
          {
            label: "pocketbase superuser upsert",
            head: [
              { lit: "superuser" },
              { lit: "upsert" },
              { val: "email" },
              { val: "secret", redact: true },
            ],
            flags: [{ name: "--dir", form: "either", value: "path" }],
          },
          {
            label: "pocketbase migrate up",
            head: [{ lit: "migrate" }, { lit: "up" }],
            flags: [
              { name: "--dir", form: "either", value: "path" },
              { name: "--migrationsDir", form: "either", value: "path" },
            ],
          },
          { label: "pocketbase update", head: [{ lit: "update" }], flags: [] },
          { label: "pocketbase --version", head: [{ lit: "--version" }], flags: [] },
        ],
      },
    ],
  },
];

export function findCaller(resource: string): Caller | undefined {
  return FAMILY.find((c) => c.resource === resource);
}

export function findProgram(caller: Caller, id: string): Program | undefined {
  return caller.programs.find((p) => p.id === id);
}

/**
 * One line per caller, for the startup banner.
 *
 * `isInstalled` IS REQUIRED, and the banner was wrong without it. The
 * allowlist is hardcoded and ships complete, so an unfiltered list told every
 * server that every family member spawns its programs — on servers that have
 * none of those resources. Reported 2026-11-01 from a boot log naming
 * resources that were not installed. A status line that describes a different
 * server's software is worse than no line.
 *
 * Injected rather than read here so this module stays pure data with no
 * runtime dependency; `installSpawn()` supplies the real check.
 */
export function describeFamily(isInstalled: (resource: string) => boolean): string[] {
  return FAMILY.filter((c) => isInstalled(c.resource)).map(
    (c) => `${c.resource} → ${c.programs.map((p) => p.id).join(", ")}`
  );
}
