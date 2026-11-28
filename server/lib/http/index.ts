// index.ts — installs the router at tLib boot.
//
// The mount table and the bridge are installed eagerly whether or not a
// listener binds: a consumer's Lua can run RegisterWebApp before tLib's own
// onResourceStart handler does, and a registry that isn't installed yet would
// lose the mount silently. When `tlib_http_port`/`tlib_http_host` ask for a
// listener it binds eagerly too, for the same reason.

import { detectPublicIP } from "../realtime/public-ip";
import { registerBridge } from "./bridge";
import { bootNotices, resolveConfig } from "./config";
import { fEmit, fGetConvar, fGetCurrentResourceName, fGetResourceMetadata, fOn } from "./fivem";
import { setHubIdentity } from "./hub";
import { ingressUrlFrom } from "./ingress";
import { registerInProcess } from "./mounts";
import { hubRow, rejectedOverrideNotice } from "./public-url";
import { clear, unregisterResource } from "./registry";
import { Router } from "./router";
import { HttpReadiness } from "./status";

let router: Router | null = null;
// Separate from `router`, which is legitimately null for the whole lifetime of a
// server that binds no listener.
let installed = false;

function log(level: "info" | "warn" | "error", msg: string): void {
  const prefix = "[tLib/http]";
  if (level === "error") console.error(`${prefix} ${msg}`);
  else if (level === "warn") console.warn(`${prefix} ${msg}`);
  else console.log(`${prefix} ${msg}`);
}

/** sv_hostname with FiveM colour codes (^1, ^*, ~r~) stripped. */
function serverName(): string {
  try {
    const raw = fGetConvar("sv_hostname", "");
    const clean = raw
      .replace(/\^[0-9*_~=]/g, "")
      .replace(/~[a-z]~/gi, "")
      .trim();
    return clean || "FiveM Server";
  } catch {
    return "FiveM Server";
  }
}

export function current(): Router | null {
  return router;
}

/**
 * `tLib 1.2 · build 20261124-ab12cd34 (3f9c1a2)` for the hub footer, degrading a term at
 * a time: a source checkout has no stamp and prints the version alone.
 *
 * `version` is the compatibility contract and the build id is the artefact, and the two
 * are shown together on purpose — one version string naming two different sets of bytes is
 * the fault this answers, so a page carrying only the version answers nothing.
 */
export function hubIdentity(
  readMetadata: typeof fGetResourceMetadata = fGetResourceMetadata,
  resource: string = fGetCurrentResourceName()
): string {
  const meta = (key: string): string => {
    try {
      const value = readMetadata(resource, key, 0);
      return typeof value === "string" ? value.trim() : "";
    } catch {
      return "";
    }
  };
  const version = meta("version");
  const build = meta("tlib_build");
  const commit = meta("tlib_commit");
  let out = version ? `tLib ${version}` : "tLib";
  if (build) out += ` · build ${build}`;
  if (build && commit) out += ` (${commit})`;
  return out;
}

export function installHttp(): void {
  if (installed) return;

  let cancelDetection: (() => void) | undefined;
  setHubIdentity(hubIdentity());
  const cfg = resolveConfig();
  const ingressEnabled = fGetConvar("tlib_http_ingress", "true") !== "false";

  /**
   * The published port: the listener's when one binds, the FiveM server port's
   * when none does.
   *
   * READ LAZILY. `netPort` is NOT populated when a resource's bundle loads —
   * FXServer fills it later in boot, and `GetConvar("netPort", "")` returns the
   * string "0" until it does. Snapshotting it here published
   * `http://<host>:0`, and `0` is finite so no guard caught it. Measured live:
   * "0" at install, "30120" once the server was up.
   *
   * A function rather than a retry loop because readiness already re-runs on
   * every status transition, and by the time an address is published the port
   * is there.
   */
  const advertisedPort = (): number | null => {
    if (cfg.port !== null) return cfg.port;
    const n = Number.parseInt(fGetConvar("netPort", ""), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  for (const notice of bootNotices(cfg, ingressEnabled)) log(notice.level, notice.message);

  const doors = { listener: cfg.port !== null, ingress: ingressEnabled };
  let announcedRemote = false;
  const readiness = new HttpReadiness(
    cfg.publicUrlOverride,
    advertisedPort,
    (status) => {
      // Once, with no address in it: the line a consumer prints is "your panel has been reached
      // from another machine", and the address of whoever reached it is theirs to keep.
      if (status.reachedFromOutside && !announcedRemote) {
        announcedRemote = true;
        fEmit("tlib:http:remote", status.reachedAt);
      }
      // Server-local notification; subscribe then query GetHttpStatus so a late
      // consumer cannot miss readiness. The hub URL goes to tLib's startup banner,
      // not a separate log line; a failure still logs loudly.
      //
      // A detected address names itself and the convar (`tlib_http_public_url`) in
      // the same row — see `status.ts` on why a guess must not read as a fact.
      if (status.ready) {
        // Prefer the ingress for the banner, but preserve proxy URLs without an explicit port.
        const ingressUrl = ingressEnabled
          ? ingressUrlFrom(status.publicUrl, fGetConvar("netPort", ""), fGetCurrentResourceName())
          : null;

        // One row, one address, no second line. The listener's URL is not news at
        // boot: an operator who opened that port knows its number, and one who did
        // not must not be told to go there. Which door carries what belongs in the
        // docs, not in a status line. `tlib_http_port 7777` is not suggested here
        // either: on a host that never allocated 7777 it binds a socket nobody can reach.
        fEmit(
          "tlib:vcInfo:hub",
          hubRow(ingressUrl ?? status.publicUrl ?? "", status.publicUrlDetected)
        );
      } else if (status.publicUrlState === "failed") log("warn", status.error!);
      fEmit("tLib:http:status", status);
    },
    doors
  );
  // Never throws into a request: the subscribers of `tlib:http:remote` are other resources.
  const notePeer = (address: unknown, userAgent?: unknown) => {
    try {
      readiness.noteRequestFrom(address, userAgent);
    } catch (error) {
      log("warn", `could not record a visitor: ${error instanceof Error ? error.message : error}`);
    }
  };
  registerBridge(() => readiness.snapshot(), log, undefined, notePeer);
  installed = true;

  // tLib's own in-process mounts (realtime at /rt). Registered either way: with
  // no listener the ingress answers it 501, which is the honest answer for a
  // destination that cannot be served through that door.
  registerInProcess(log);

  if (cfg.port !== null) {
    const bound = new Router(
      { ...cfg, port: cfg.port },
      serverName,
      log,
      (state, localUrl, error) => {
        //  `tlib_http_port` set to the FiveM server port means "serve there",
        // which is what happens anyway — so it must behave exactly like leaving it
        // unset, not like a broken listener. Binding it cannot work: FXServer
        // already owns that socket, so the attempt fails EADDRINUSE and a
        // perfectly reasonable-looking config produced a server with no door.
        //
        // Ingress-gated, because "what happens anyway" IS the ingress: with
        // `tlib_http_ingress false` nothing serves that port. Measured 2026-11-25
        // at ingress false, port 30120 — this branch said no listener was needed
        // and both /tLib doors then answered nothing.
        //
        // Compared HERE rather than before `start()` because `netPort` is not
        // readable yet on a COLD BOOT — it reads "0" while FXServer is still
        // starting, and only a resource restart sees the real value. By the time a
        // bind has failed it is always readable.
        if (
          state === "failed" &&
          ingressEnabled &&
          cfg.port === Number.parseInt(fGetConvar("netPort", ""), 10)
        ) {
          log(
            "info",
            "'tlib_http_port' is the FiveM server port, which already serves the hub — " +
              "no second listener is needed, and none was bound."
          );
          readiness.listener("disabled", null, null);
          // true suppresses the Router's "hub unreachable" EADDRINUSE error.
          return true;
        }
        readiness.listener(state, localUrl, error);
      },
      notePeer
    );
    router = bound;
    bound.start();
  }

  // Never publish implicit localhost while discovery is outstanding or failed.
  if (readiness.snapshot().publicUrlState === "resolving") {
    if (readiness.snapshot().publicUrlOverride === "rejected") {
      log("warn", rejectedOverrideNotice(cfg.publicUrlOverride ?? ""));
    }
    cancelDetection = detectPublicIP((ip) => readiness.resolveAddress(ip));
  }

  const selfName = fGetCurrentResourceName();

  // Any resource stopping drops its mounts, or a restarted resource could not
  // re-register since the registry refuses collisions.
  fOn("onResourceStop", (stopped: unknown) => {
    // `installed` rather than an identity check on the router: there may be no
    // router, and clearing it is what makes a handler from a previous lifetime
    // inert once this one has torn down.
    if (typeof stopped !== "string" || !installed) return;

    if (stopped === selfName) {
      cancelDetection?.();
      // `Router.stop()` reports "stopped" itself. With no listener nothing else
      // would, and an outstanding IP detection would then land on a dead
      // lifetime and publish into it.
      if (router) router.stop();
      else readiness.listener("stopped");
      router = null;
      installed = false;
      clear();
      return;
    }

    unregisterResource(stopped);
  });

  // Notify early subscribers even when construction required no readiness transition.
  fEmit("tLib:http:status", readiness.snapshot());
}
