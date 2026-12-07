/**
 * What a script that declared itself may send, and what never leaves a server.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  anyEnabled,
  type Declaration,
  declare,
  hardwareAllowed,
  resetDeclarations,
  resolve,
} from "../../server/lib/telemetry/consent";
import { admitBatch } from "../../server/lib/telemetry/index";
import { consoleErrorEvent, playerBucket, usageEvent } from "../../server/lib/telemetry/report";
import { scrubReport } from "../../shared/ts/telemetry/scrub";

const g = globalThis as unknown as Record<string, unknown>;
const HOST = [
  "GetConvar",
  "GetCurrentResourceName",
  "GetResourcePath",
  "GetNumPlayerIndices",
  "GetResourceState",
  "GetNumResourceMetadata",
  "GetResourceMetadata",
];
let convars: Record<string, string>;
const escrowIgnore = ["config/config.lua", "layouts/**/*.*"];

beforeEach(() => {
  convars = {};
  g.GetConvar = (name: string, fallback: string) => convars[name] ?? fallback;
  g.GetCurrentResourceName = () => "tLib";
  g.GetResourcePath = () => null;
  g.GetNumPlayerIndices = () => 40;
  g.GetResourceState = (r: string) => (r === "qb-core" ? "started" : "missing");
  g.GetNumResourceMetadata = () => escrowIgnore.length;
  g.GetResourceMetadata = (_r: string, _k: string, i: number) => escrowIgnore[i];
});
afterEach(resetDeclarations);
afterAll(() => {
  for (const name of HOST) delete g[name];
});

const radio = (over: Partial<Declaration> = {}): Declaration => ({
  product: "tradio",
  version: "7.3",
  enabled: true,
  hardware: false,
  features: ["p25", "911"],
  ...over,
});

describe("who may send", () => {
  test("a declared script is on by default, an undeclared one is not", () => {
    declare("radio", radio());
    expect(resolve("radio")).toMatchObject({ enabled: true, source: "config" });
    expect(resolve("tls").enabled).toBe(false);
    expect(resolve().enabled).toBe(false);
    expect(anyEnabled()).toBe(true);
  });

  test("Config.Telemetry = false is off, and nothing at all is sent", () => {
    declare("radio", radio({ enabled: false }));
    expect(resolve("radio").enabled).toBe(false);
    expect(anyEnabled()).toBe(false);
  });

  test("the convar can switch everything off, never a script's own off back on", () => {
    declare("radio", radio());
    convars.tlib_telemetry = "0";
    expect(anyEnabled()).toBe(false);
    convars.tlib_telemetry = "1";
    declare("radio", radio({ enabled: false }));
    expect(resolve("radio").enabled).toBe(false);
    expect(resolve("tls").enabled).toBe(true);
  });

  test("player hardware needs its own switch", () => {
    declare("radio", radio());
    expect(hardwareAllowed("radio")).toBe(false);
    declare("radio", radio({ hardware: true }));
    expect(hardwareAllowed("radio")).toBe(true);
    convars.tlib_telemetry = "0";
    expect(hardwareAllowed("radio")).toBe(false);
  });
});

describe("a client batch", () => {
  const events = [
    { event: "tlib.environment_reported", at: 1, dimensions: {}, measures: {} },
    { event: "tlib.usage_reported", at: 1, dimensions: {}, measures: {} },
    {
      event: "tlib.error_reported",
      at: 1,
      dimensions: { resource: "adrp-radio" },
      measures: {},
      stack: 'Error: no channel "Alpha Dispatch"\n at x (nui/assets/index.js:1:2)',
    },
  ];

  test("carries the product, not the folder name, and no hardware or usage", () => {
    declare("adrp-radio", radio());
    const out = admitBatch(events, { resource: "adrp-radio" }, []) as Array<{
      event: string;
      dimensions: Record<string, string>;
      stack?: string;
    }>;
    expect(out.map((e) => e.event)).toEqual(["tlib.error_reported"]);
    expect(out[0]?.dimensions.resource).toBe("tradio");
    expect(out[0]?.dimensions.resourceVersion).toBe("7.3");
    expect(out[0]?.stack).not.toContain("Alpha");
  });

  test("is dropped whole for a script that is off", () => {
    declare("adrp-radio", radio({ enabled: false }));
    expect(admitBatch(events, { resource: "adrp-radio" }, [])).toEqual([]);
  });
});

describe("what scrubReport removes", () => {
  const known = ["Jane Doe", "Sunshine State RP"];
  const cases: Array<[string, string[]]> = [
    ["player Jane Doe has no unit", ["Jane Doe"]],
    ["Sunshine State RP: failed", ["Sunshine State RP"]],
    ["no player 'xX_Sniper_Xx' online", ["xX_Sniper_Xx"]],
    ["can't find 'Bob Smith' in list", ["Bob Smith"]],
    ["fetch https://my-community.com:30120/hooks?k=abc failed", ["my-community", "abc"]],
    ["connect play.example-rp.gg:30120 refused", ["example-rp"]],
    ["mail owner@example.org", ["owner@"]],
    ["open C:\\Users\\Tommy\\FXServer\\server data\\data.json: denied", ["Tommy", "server data"]],
    ["open /home/steve/fx/resources/[local]/x.json", ["steve", "[local]"]],
    ["identifier license:0123456789abcdef from 203.0.113.9", ["0123456789abcdef", "203.0.113.9"]],
    ["mysql://root:hunter2@10.0.0.2/es failed", ["hunter2", "root:"]],
    ['Unexpected token J, "Jane said meet at the bank" is not valid JSON', ["meet at the bank"]],
  ];
  for (const [input, gone] of cases) {
    test(input, () => {
      const out = scrubReport(input, known);
      for (const secret of gone) expect(out).not.toContain(secret);
    });
  }

  test("keeps what the runtime names from our own code", () => {
    const lua = "@tradio/server/sv_radio.lua:12: attempt to index a nil value (field 'channels')";
    expect(scrubReport(lua, known)).toBe(lua);
    const js = "TypeError: Cannot read properties of undefined (reading 'freq')";
    expect(scrubReport(js, known)).toBe(js);
  });
});

describe("a script error off the console", () => {
  const block = (file: string) =>
    `^1SCRIPT ERROR: @adrp-radio/${file}:42: attempt to call a nil value^7\n` +
    `^3> ^7handler^7 (^5@adrp-radio/${file}^7:40)\n^3> ^7x (@[adrp]-core/server.lua:1)`;

  test("becomes one report with our product and no other resource's name", () => {
    const event = consoleErrorEvent("adrp-radio", block("server/sv_radio.lua"), radio(), [], 5);
    expect(event?.dimensions).toMatchObject({
      resource: "tradio",
      errorKind: "lua_error",
      location: "server.sv_radio.lua:42",
    });
    expect(event?.stack).toContain("@tradio/server/sv_radio.lua:42");
    expect(event?.stack).not.toContain("adrp");
    expect(event?.stack).not.toContain("^");
  });

  // As the Enhanced server prints it: lower-cased folder, frames without `@`.
  test("hides a renamed folder however the server spells it", () => {
    const text =
      "@smiths_radio/server/sv_radio.lua:8: Smiths_Radio failed\n> [global chunk] (smiths_radio/server/sv_radio.lua:8)\n> x (es_extended/server/main.lua:3)";
    const event = consoleErrorEvent("Smiths_Radio", text, radio(), [], 5);
    expect(event?.dimensions.location).toBe("server.sv_radio.lua:8");
    expect(event?.stack?.toLowerCase()).not.toContain("smiths");
    expect(event?.stack).toContain("(tradio/server/sv_radio.lua:8)");
    expect(event?.stack).toContain("(other/server/main.lua:3)");
  });

  test("is not ours when it was raised in a file the owner edits", () => {
    expect(consoleErrorEvent("adrp-radio", block("config/config.lua"), radio(), [], 5)).toBeNull();
    expect(consoleErrorEvent("adrp-radio", block("layouts/a/b.lua"), radio(), [], 5)).toBeNull();
  });
});

describe("the usage count", () => {
  test("holds a version, a framework, a bucket and toggle names", () => {
    expect(usageEvent(radio(), 5).dimensions).toEqual({
      resource: "tradio",
      resourceVersion: "7.3",
      surface: "server",
      framework: "qbcore",
      playerBucket: "33-64",
      features: "p25.911",
    });
  });

  test("buckets the player count", () => {
    expect([0, 1, 8, 9, 64, 128, 129].map(playerBucket)).toEqual([
      "0",
      "1-8",
      "1-8",
      "9-32",
      "33-64",
      "65-128",
      "129-plus",
    ]);
  });
});
