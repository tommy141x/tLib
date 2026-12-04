// Typed handles to the FiveM runtime globals, resolved through globalThis.
// See ../http/fivem.ts for why that indirection is required.

type ExportsFn = (name: string, fn: (...args: unknown[]) => unknown) => void;
type OnFn = (event: string, handler: (...args: unknown[]) => void) => void;
type EmitFn = (event: string, ...args: unknown[]) => void;

const g = globalThis as unknown as {
  exports: ExportsFn;
  on: OnFn;
  emit: EmitFn;
  GetInvokingResource?: () => string | null;
  GetResourcePath?: (resourceName: string) => string | null;
  GetCurrentResourceName?: () => string;
  GetResourceMetadata?: (resourceName: string, key: string, index: number) => string | null;
  GetResourceState?: (resourceName: string) => string | null;
};

export const fExports: ExportsFn = g.exports;
export const fOn: OnFn = g.on;
/** Used to feed tLib's own startup banner rather than printing extra lines. */
export const fEmit: EmitFn = g.emit;

/**
 * The resource on the other end of an export call.
 *
 * Taken from the runtime rather than the payload, so a caller cannot spawn under
 * someone else's name and a stopping resource's children can be reaped without
 * trusting it to have labelled them honestly.
 */
export function invokingResource(): string {
  try {
    return g.GetInvokingResource?.() ?? "";
  } catch {
    return "";
  }
}

/** Where a resource's files are, which is the boundary a spawn may not cross. */
export function resourcePath(resourceName: string): string {
  try {
    return g.GetResourcePath?.(resourceName) ?? "";
  } catch {
    return "";
  }
}

/**
 * Every `author` a resource's own fxmanifest declares, not just index 0: tDB
 * opens with `Tommy Johnston` and other manifests with `TIMMYG Studios`, and
 * reading only the first warned on every boot for some of them.
 *
 * Worth logging, never worth trusting — a resource writes its own manifest,
 * so this identifies an honest copy, not an attacker. Nothing branches on it;
 * see `gate.ts`.
 */
export function resourceAuthors(resourceName: string): string[] {
  const found: string[] = [];
  try {
    // No count is exposed, so read until the metadata runs out. The bound is a
    // guard against a runtime that returns the same value forever, not a limit
    // anyone should hit.
    for (let index = 0; index < 8; index++) {
      const value = g.GetResourceMetadata?.(resourceName, "author", index);
      if (!value) break;
      found.push(value);
    }
  } catch {
    // An engine that will not answer reads as "declares nothing", which warns.
  }
  return found;
}

/**
 * Whether a resource exists on this server at all.
 *
 * `missing` is the engine's answer for a resource that is not on disk, and it
 * is the only state that means "not installed" — `stopped` is an installed
 * resource that may yet start, so the banner counts it. An engine that will
 * not answer reads as installed, because the allowlist is disclosure and
 * under-reporting it is worse than naming something that cannot run.
 */
export function resourceInstalled(resourceName: string): boolean {
  try {
    const state = g.GetResourceState?.(resourceName);
    if (!state) return true;
    return state !== "missing" && state !== "unknown";
  } catch {
    return true;
  }
}

export function currentResource(): string {
  try {
    return g.GetCurrentResourceName?.() ?? "tLib";
  } catch {
    return "tLib";
  }
}
