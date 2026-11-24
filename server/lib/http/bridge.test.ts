import { expect, test } from "bun:test";
import { type BridgeRuntime, ingressDoorState, registerBridge } from "./bridge.ts";
import { clear, register } from "./registry";
import type { HttpStatus } from "./status";

/*
 * Whether a consumer can serve its own mount on the FiveM server port.
 *
 * FXServer routes `/<resource>/<path>` to that resource's own SetHttpHandler before any
 * resource code runs, so a consumer that mounts without loading
 * `@tLib/server/sv_http_ingress.lua` registers fine, gets a hub card, and 404s on every
 * link — with FXServer's own bare `Not found.`, which names nothing.
 *
 * Driven through plain functions rather than mocks: `ingressDoorState` takes its two
 * metadata readers as arguments precisely so this needs no runtime and no module
 * interception (bun's `mock.module` is process-global and leaks across files).
 */

/** A fake resource whose `server_script` entries are `entries`. */
function manifest(entries: string[]) {
  return {
    count: (_res: string, key: string) => (key === "server_script" ? entries.length : 0),
    read: (_res: string, key: string, i: number) =>
      key === "server_script" ? (entries[i] ?? null) : null,
  };
}

test("a consumer that loads the door passes", () => {
  const m = manifest(["server/sv_main.lua", "@tLib/server/sv_http_ingress.lua"]);
  expect(ingressDoorState("tRadio", m.count, m.read)).toBe("loaded");
});

test("a consumer that does not load the door is caught — the reported case", () => {
  // tRadio before it shipped the door: mounts, is hub-listed, serves nothing.
  const m = manifest(["config/config.lua", "server/sv_radio.lua", "server/dist/bundle.js"]);
  expect(ingressDoorState("tRadio", m.count, m.read)).toBe("missing");
});

test("a consumer that loads the door as a shared_script passes too", () => {
  // `shared_script` also puts the file in the server VM, and this only scanned
  // `server_script` — so a resource with one script list was reported as not
  // loading the door at all, at `error`, the one level that must not cry wolf.
  const m = {
    count: (_res: string, key: string) => (key === "shared_script" ? 1 : 0),
    read: (_res: string, key: string) =>
      key === "shared_script" ? "@tLib/server/sv_http_ingress.lua" : null,
  };
  expect(ingressDoorState("tRadio", m.count, m.read)).toBe("loaded");

  // And a resource with both lists where NEITHER carries the door is still caught:
  // a zero count on one key is an answer, not an unanswerable runtime.
  const both = {
    count: (_res: string, key: string) =>
      key === "server_script" ? 2 : key === "shared_script" ? 1 : 0,
    read: () => "config/config.lua",
  };
  expect(ingressDoorState("tRadio", both.count, both.read)).toBe("missing");
});

test("the match survives separators and casing, which the manifest does not normalise", () => {
  for (const entry of [
    "@tLib/server/sv_http_ingress.lua",
    "@tlib/server/sv_http_ingress.lua",
    "@TLIB/SERVER/SV_HTTP_INGRESS.LUA",
    "@tLib\\server\\sv_http_ingress.lua",
  ]) {
    const m = manifest([entry]);
    expect(ingressDoorState("x", m.count, m.read)).toBe("loaded");
  }
  // And it is a SUFFIX match, not a substring one: a resource of its own with a
  // similarly-named script must not be mistaken for the door.
  const near = manifest([
    "server/sv_http_ingress.lua.bak",
    "my_tlib/server/sv_http_ingress_shim.lua",
  ]);
  expect(ingressDoorState("x", near.count, near.read)).toBe("missing");
});

// "unknown" is its own answer and not a quiet "loaded", because the two callers want
// opposite things from it: the mount refusal must not fire on it and the hub card must
// not be drawn on it. A boolean had to choose one of those silently, and chose the one
// that leaves the hub advertising 404s.
test("a runtime that cannot answer says UNKNOWN, never loaded and never missing", () => {
  const throws = () => {
    throw new Error("native unavailable");
  };
  expect(ingressDoorState("tRadio", throws as never, throws as never)).toBe("unknown");

  // A count the engine could not produce is unknown, not "zero scripts". Zero across
  // both keys is unknown too: a resource with no script list at all did not load the
  // door, but neither did it load the code that mounts, so nothing asked.
  for (const bad of [0, -1, Number.NaN]) {
    expect(
      ingressDoorState(
        "tRadio",
        () => bad,
        () => null
      )
    ).toBe("unknown");
  }

  // A reader that throws stops the scan: a door found after it would be a guess about
  // what the entries this never read say.
  const flaky = (_r: string, _k: string, i: number) => {
    if (i === 0) throw new Error("bad index");
    return "@tLib/server/sv_http_ingress.lua";
  };
  expect(ingressDoorState("tRadio", () => 2, flaky)).toBe("unknown");

  // A non-string entry is the same unanswerable case, not an absent door.
  expect(
    ingressDoorState(
      "tRadio",
      () => 1,
      () => null
    )
  ).toBe("unknown");
});

/*
 * The hub's card filter, driven through the real export rather than through a predicate
 * written by the test — because the collapse this covers lived entirely in how `bridge.ts`
 * turned the three states into the predicate's boolean, and a hand-written `() => false`
 * cannot see it.
 */

/** The hub-rendering call `sv_http_ingress.lua` makes: tLib's own door, at `/`. */
function hubHtml(runtime: Partial<BridgeRuntime>): string {
  const exported = new Map<string, (...a: unknown[]) => unknown>();
  registerBridge(
    () => ({ ready: true, door: "ingress", publicUrl: "http://host:30120" }) as HttpStatus,
    () => {},
    {
      exports: ((name: string, fn: (...a: unknown[]) => unknown) => {
        exported.set(name, fn);
      }) as unknown as BridgeRuntime["exports"],
      invokingResource: (() => "tLib") as BridgeRuntime["invokingResource"],
      ...runtime,
    }
  );
  const resolve = exported.get("ResolveHttpIngress");
  const r = resolve?.("GET", "/", "Test Server", "/tLib", "tLib") as { body?: string };
  return r?.body ?? "";
}

const hubMount = (resource: string, mount: string, title: string) =>
  ({
    kind: "proxy" as const,
    id: resource,
    mount,
    title,
    listed: true,
    resourceName: resource,
    upstream: { host: "127.0.0.1", port: 7777 },
    stripPrefix: true,
  }) as Parameters<typeof register>[0];

test("a metadata reader that throws leaves every card on the hub", () => {
  clear();
  register(hubMount("tRadio", "/tRadio", "Dispatch"));
  register(hubMount("tDB", "/tDB", "Database"));

  const throws = () => {
    throw new Error("resource not in the metadata store yet");
  };
  const html = hubHtml({ countMetadata: throws as never, readMetadata: throws as never });

  // Was: "unknown" failed the `=== "loaded"` test for both, so the hub rendered its
  // nothing-here page and an operator saw an empty panel for a fault in neither resource.
  expect(html).toContain("Dispatch");
  expect(html).toContain("Database");
  expect(html).toContain("2 destinations available");
});

test("absent metadata readers skip the check instead of withholding everything", () => {
  clear();
  register(hubMount("tRadio", "/tRadio", "Dispatch"));

  // Every caller that builds a BridgeRuntime by hand omits both readers, which is why they
  // are optional at all; the check cannot run and so costs nobody a card.
  expect(hubHtml({})).toContain("Dispatch");
});

test("a resource proven not to load the door still loses its card", () => {
  clear();
  register(hubMount("tRadio", "/tRadio", "Dispatch"));
  register(hubMount("tCAD", "/cad", "CAD"));

  const html = hubHtml({
    countMetadata: ((_r: string, key: string) => (key === "server_script" ? 1 : 0)) as never,
    readMetadata: ((resource: string) =>
      resource === "tRadio" ? "@tLib/server/sv_http_ingress.lua" : "server/sv_main.lua") as never,
  });
  expect(html).toContain("Dispatch");
  expect(html).not.toContain("CAD");
  expect(html).toContain("1 destination available");
});

/*
 * The hub's card filter, driven through the real export rather than through a predicate
 * written by the test — because the collapse this covers lived entirely in how `bridge.ts`
 * turned the three states into the predicate's boolean, and a hand-written `() => false`
 * cannot see it.
 */

/** The hub-rendering call `sv_http_ingress.lua` makes: tLib's own door, at `/`. */
function hubHtml(runtime: Partial<BridgeRuntime>): string {
  let resolve: ((...a: unknown[]) => unknown) | null = null;
  registerBridge(
    () => ({ ready: true, door: "ingress", publicUrl: "http://host:30120" }) as HttpStatus,
    () => {},
    {
      exports: ((name: string, fn: (...a: unknown[]) => unknown) => {
        if (name === "ResolveHttpIngress") resolve = fn;
      }) as unknown as BridgeRuntime["exports"],
      invokingResource: (() => "tLib") as BridgeRuntime["invokingResource"],
      ...runtime,
    }
  );
  const r = resolve?.("GET", "/", "Test Server", "/tLib", "tLib") as { body?: string };
  return r?.body ?? "";
}

const hubMount = (resource: string, mount: string, title: string) =>
  ({
    kind: "proxy" as const,
    id: resource,
    mount,
    title,
    listed: true,
    resourceName: resource,
    upstream: { host: "127.0.0.1", port: 7777 },
    stripPrefix: true,
  }) as Parameters<typeof register>[0];

test("a metadata reader that throws leaves every card on the hub", () => {
  clear();
  register(hubMount("tRadio", "/tRadio", "Dispatch"));
  register(hubMount("tDB", "/tDB", "Database"));

  const throws = () => {
    throw new Error("resource not in the metadata store yet");
  };
  const html = hubHtml({ countMetadata: throws as never, readMetadata: throws as never });

  // Was: "unknown" failed the `=== "loaded"` test for both, so the hub rendered its
  // nothing-here page and an operator saw an empty panel for a fault in neither resource.
  expect(html).toContain("Dispatch");
  expect(html).toContain("Database");
  expect(html).toContain("2 destinations available");
});

test("absent metadata readers skip the check instead of withholding everything", () => {
  clear();
  register(hubMount("tRadio", "/tRadio", "Dispatch"));

  // Every caller that builds a BridgeRuntime by hand omits both readers, which is why they
  // are optional at all; the check cannot run and so costs nobody a card.
  expect(hubHtml({})).toContain("Dispatch");
});

test("a resource proven not to load the door still loses its card", () => {
  clear();
  register(hubMount("tRadio", "/tRadio", "Dispatch"));
  register(hubMount("tCAD", "/cad", "CAD"));

  const html = hubHtml({
    countMetadata: ((_r: string, key: string) =>
      key === "server_script" ? 1 : 0) as never,
    readMetadata: ((resource: string) =>
      resource === "tRadio" ? "@tLib/server/sv_http_ingress.lua" : "server/sv_main.lua") as never,
  });
  expect(html).toContain("Dispatch");
  expect(html).not.toContain("CAD");
  expect(html).toContain("1 destination available");
});
