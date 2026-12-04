import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { detectPublicIP } from "../realtime/public-ip";
import { registerBridge } from "./bridge";
import { clear, hubDestinations, list, unregisterResource } from "./registry";
import { HttpReadiness, type HttpStatus } from "./status";
import { isVisitor } from "./visitor";

beforeEach(clear);
afterEach(clear);

function harness(
  override: string | null = null,
  doors = { listener: true, ingress: true },
  // The published port follows the door: a listener's own port, or the FiveM
  // server port when nothing binds. `installHttp` makes the same choice.
  port = doors.listener ? 7777 : 30120
) {
  const events: HttpStatus[] = [];
  const state = new HttpReadiness(
    override,
    () => port,
    (value) => events.push(value),
    doors
  );
  const exports = new Map<string, (...args: unknown[]) => unknown>();
  registerBridge(
    () => state.snapshot(),
    () => {},
    {
      exports: (name, fn) => {
        exports.set(name, fn);
      },
      invokingResource: () => "consumer",
    }
  );
  const call = (name: string, ...args: unknown[]) => exports.get(name)!(...args) as any;
  const mount = (mountPath = "/dispatch") =>
    call("RegisterWebApp", {
      id: "radio",
      mount: mountPath,
      port: 12345,
      stripPrefix: true,
    });
  return { state, events, call, mount };
}

describe("HTTP publication readiness", () => {
  /**
   * Setting `tlib_http_port` to the FiveM server port must behave exactly as
   * leaving it unset. FXServer already owns that socket, so the bind fails
   * EADDRINUSE — and before this, a reasonable-looking config produced a server
   * with no door at all, because `doors.listener` stayed true and `door()`
   * waited forever for a listener that could never come up.
   */
  test("a listener disabled at runtime falls through to the ingress door", () => {
    const events: HttpStatus[] = [];
    const state = new HttpReadiness(
      null,
      () => 30120,
      (v) => events.push(v),
      {
        listener: true,
        ingress: true,
      }
    );
    state.resolveAddress("203.0.113.9");
    expect(state.snapshot().door).toBeNull();

    state.listener("disabled", null, null);
    const snap = state.snapshot();
    expect(snap.door).toBe("ingress");
    expect(snap.ready).toBe(true);
    expect(snap.publicUrl).toBe("http://203.0.113.9:30120");
  });

  /**
   *  `netPort` is not populated when a resource's bundle loads. FXServer fills
   * it later in boot, and `GetConvar("netPort", "")` reads as the string "0"
   * until it does — so a readiness that CAPTURED the port published
   * `http://<host>:0`. Zero is finite, so no range guard caught it; it reached
   * an operator's banner and tDB's admin link as `http://172.11.122.115:0/tDB/_/`.
   *
   * The port is therefore read through a getter at each resolve. These two cases
   * are that contract: unknown yet means NOT ready, and the value that lands is
   * the one read later, never the one read at construction.
   */
  test("a port that is not knowable yet does not publish a zero port", () => {
    const events: HttpStatus[] = [];
    const state = new HttpReadiness(
      null,
      () => null,
      (v) => events.push(v),
      {
        listener: false,
        ingress: true,
      }
    );
    state.resolveAddress("203.0.113.9");
    const snap = state.snapshot();
    expect(snap.ready).toBe(false);
    expect(snap.publicUrl ?? "").not.toContain(":0");
  });

  test("the port read LATER is the one published, not the one at construction", () => {
    let port: number | null = null;
    const events: HttpStatus[] = [];
    const state = new HttpReadiness(
      null,
      () => port,
      (v) => events.push(v),
      {
        listener: false,
        ingress: true,
      }
    );
    // Boot order: the address resolves before FXServer has filled netPort.
    state.resolveAddress("203.0.113.9");
    expect(state.snapshot().ready).toBe(false);

    port = 30120;
    state.resolveAddress("203.0.113.9");
    expect(state.snapshot().publicUrl).toBe("http://203.0.113.9:30120");
  });

  test("pending discovery never advertises localhost or reserves a mount", () => {
    const h = harness();
    h.state.listener("listening", "http://127.0.0.1:7777");
    expect(h.call("GetHttpStatus").ready).toBe(false);
    expect(h.call("GetHubUrl")).toBe("");
    expect(h.mount()).toMatchObject({ ok: false, retryable: true });
    expect(h.mount().url).toBeUndefined();
    expect(list()).toHaveLength(0);
    h.state.resolveAddress("203.0.113.10");
    expect(h.events.at(-1)?.ready).toBe(true);
    expect(h.mount()).toEqual({ ok: true, url: "http://203.0.113.10:7777/dispatch" });
    expect(h.call("GetHubUrl")).toBe("http://203.0.113.10:7777");
  });

  test("discovery before binding still waits for a listening socket", () => {
    const h = harness();
    h.state.resolveAddress("203.0.113.10");
    expect(h.mount()).toMatchObject({ ok: false, retryable: true });
    h.state.listener("listening", "http://127.0.0.1:7777");
    expect(h.mount().ok).toBe(true);
  });

  test("registration exports preserve one mount with independent child hub links", () => {
    const h = harness("https://mycommunity.net");
    h.state.listener("listening", "http://127.0.0.1:7777");
    const result = h.call("RegisterWebApp", {
      id: "radio",
      mount: "/dispatch",
      port: 12345,
      listed: false,
      hubLinks: [
        { id: "admin", path: "/admin", title: "Radio Admin", listed: true },
        { id: "external", path: "https://evil.example" },
      ],
    });
    expect(result).toEqual({ ok: true, url: "https://mycommunity.net/dispatch" });
    expect(list()).toHaveLength(1);
    expect(hubDestinations()).toMatchObject([{ path: "/dispatch/admin", title: "Radio Admin" }]);
    expect(h.call("ListWebApps")[0].hubLinks).toHaveLength(1);
  });

  test("HTTPS public 443 never changes the local HTTP 7777 endpoint", () => {
    const h = harness("https://mycommunity.net");
    h.state.listener("listening", "http://127.0.0.1:7777");
    expect(h.call("GetHttpStatus")).toMatchObject({
      ready: true,
      publicUrl: "https://mycommunity.net",
      localUrl: "http://127.0.0.1:7777",
    });
    expect(h.mount()).toEqual({ ok: true, url: "https://mycommunity.net/dispatch" });
  });

  test("bind failure suppresses publication despite a valid public address", () => {
    const h = harness("mycommunity.net");
    h.state.listener("failed", null, "address already in use");
    expect(h.mount()).toMatchObject({
      ok: false,
      retryable: true,
      error: "address already in use",
    });
    expect(h.call("GetHubUrl")).toBe("");
    expect(h.call("GetHttpStatus").localUrl).toBeNull();
    expect(list()).toHaveLength(0);
  });

  test("failed discovery has an actionable error, not localhost OAuth", () => {
    const h = harness();
    h.state.listener("listening", "http://127.0.0.1:7777");
    h.state.resolveAddress(null);
    expect(h.call("GetHttpStatus")).toMatchObject({
      ready: false,
      publicUrlState: "failed",
      publicUrl: null,
    });
    expect(h.mount().error).toContain("tlib_http_public_url");
    expect(h.call("GetHubUrl")).toBe("");
  });

  test("explicit localhost works without discovery", () => {
    const h = harness("localhost");
    h.state.listener("listening", "http://127.0.0.1:7777");
    expect(h.mount()).toEqual({ ok: true, url: "http://localhost:7777/dispatch" });
  });

  test("a stopped lifetime cannot be revived by late discovery", () => {
    const h = harness();
    h.state.listener("stopped");
    const notifications = h.events.length;
    h.state.resolveAddress("203.0.113.10");
    expect(h.events).toHaveLength(notifications);
    expect(h.call("GetHttpStatus").ready).toBe(false);
    expect(h.call("GetHubUrl")).toBe("");
  });

  test("consumer restart can re-register after owner cleanup", () => {
    const h = harness("mycommunity.net");
    h.state.listener("listening", "http://127.0.0.1:7777");
    expect(h.mount().ok).toBe(true);
    expect(h.mount().ok).toBe(false); // collisions are not silently replaced
    unregisterResource("consumer");
    expect(h.mount().ok).toBe(true);
  });

  test("tLib restart clears old mounts and publishes only the new lifetime", () => {
    const old = harness("old.mycommunity.net");
    old.state.listener("listening", "http://127.0.0.1:7777");
    expect(old.mount().ok).toBe(true);
    old.state.listener("stopped");
    clear(); // installHttp's own onResourceStop cleanup
    const next = harness("new.mycommunity.net");
    expect(next.mount().ok).toBe(false);
    next.state.listener("listening", "http://127.0.0.1:7777");
    expect(next.mount()).toEqual({ ok: true, url: "https://new.mycommunity.net/dispatch" });
    expect(old.call("GetHubUrl")).toBe("");
  });
});

/**
 * Whether the published address was configured or guessed. Not cosmetic: a
 * wrong guess doesn't announce itself, it surfaces later as a CORS refusal or
 * an unreachable OAuth redirect. `publicUrlDetected` is what lets the banner
 * row name `tlib_http_public_url` exactly when there's something to act on.
 */
describe("the published address knows whether it was configured", () => {
  test("an override is not detected, at construction", () => {
    const state = new HttpReadiness(
      "http://ij1.de:6310",
      () => 7777,
      () => {}
    );
    const snap = state.snapshot();
    expect(snap.publicUrl).toBe("http://ij1.de:6310");
    expect(snap.publicUrlDetected).toBe(false);
  });

  test("an IP discovered at runtime IS detected", () => {
    const state = new HttpReadiness(
      null,
      () => 7777,
      () => {}
    );
    state.resolveAddress("203.0.113.9");
    const snap = state.snapshot();
    expect(snap.publicUrl).toBe("http://203.0.113.9:7777");
    expect(snap.publicUrlDetected).toBe(true);
  });

  test("an override still wins when discovery lands after it", () => {
    // The ordering that matters: discovery is async, so a configured address
    // must not be relabelled as a guess by a result that arrives later.
    const state = new HttpReadiness(
      "http://ij1.de:6310",
      () => 7777,
      () => {}
    );
    state.resolveAddress("203.0.113.9");
    const snap = state.snapshot();
    expect(snap.publicUrl).toBe("http://ij1.de:6310");
    expect(snap.publicUrlDetected).toBe(false);
  });

  test("failed discovery reports detected, so the row can still name the convar", () => {
    const state = new HttpReadiness(
      null,
      () => 7777,
      () => {}
    );
    state.resolveAddress(null);
    const snap = state.snapshot();
    expect(snap.publicUrlState).toBe("failed");
    expect(snap.publicUrlDetected).toBe(true);
  });
});

/**
 * Binding a port is opt-in. With neither `tlib_http_port` nor `tlib_http_host`
 * set there is no listener and no socket to wait for, and the FiveM server port
 * ingress is the only door — so publication must proceed, and every address it
 * hands out must be spelled for that door.
 */
describe("with no listener, the FiveM server port is the door", () => {
  const noListener = { listener: false, ingress: true };

  test("readiness needs an address only, and there is no local origin to probe", () => {
    const h = harness(null, noListener);
    expect(h.call("GetHttpStatus").ready).toBe(false); // discovery outstanding
    h.state.resolveAddress("203.0.113.10");
    expect(h.call("GetHttpStatus")).toMatchObject({
      ready: true,
      door: "ingress",
      // Not "starting": a consumer that prints this state would otherwise tell
      // an operator a socket is on its way that nothing is going to bind.
      listenerState: "disabled",
      publicUrl: "http://203.0.113.10:30120",
      localUrl: null,
      error: null,
    });
  });

  test("a mount's url is its path under its OWNING resource, not under the mount", () => {
    const h = harness(null, noListener);
    h.state.resolveAddress("203.0.113.10");
    expect(h.mount("/dispatch")).toEqual({
      ok: true,
      url: "http://203.0.113.10:30120/consumer/dispatch",
    });
    expect(h.call("ListWebApps")[0].url).toBe("http://203.0.113.10:30120/consumer/dispatch");
  });

  test("a mount named after its resource is not repeated, and carries no trailing slash", () => {
    // The reason mounts are named after their resource: FXServer has already
    // consumed that segment, so the app has ONE spelling on both doors. A
    // trailing slash here would also break a consumer that compares what it was
    // given against a base it composed itself.
    const h = harness(null, noListener);
    h.state.resolveAddress("203.0.113.10");
    expect(h.mount("/consumer")).toEqual({
      ok: true,
      url: "http://203.0.113.10:30120/consumer",
    });
  });

  test("a configured public name is honoured, with the ingress path under it", () => {
    const h = harness("https://mycommunity.net", noListener);
    expect(h.mount("/consumer")).toEqual({ ok: true, url: "https://mycommunity.net/consumer" });
  });

  test("turning the ingress off as well leaves no door, and says which convar opens one", () => {
    const h = harness(null, { listener: false, ingress: false });
    h.state.resolveAddress("203.0.113.10");
    const status = h.call("GetHttpStatus");
    expect(status).toMatchObject({ ready: false, door: null, localUrl: null });
    expect(status.error).toContain("tlib_http_port");
    expect(status.error).toContain("tlib_http_ingress");
    // The remedy a managed-host operator can carry out comes first. Opening a port is
    // what staff advised germancatfish, on a host where he had no shell to do it with.
    expect(status.error!.indexOf("tlib_http_ingress")).toBeLessThan(
      status.error!.indexOf("tlib_http_port")
    );
    expect(h.mount()).toMatchObject({ ok: false, retryable: true });
    expect(list()).toHaveLength(0);
    expect(h.call("GetHubUrl")).toBe("");
  });

  test("a stopped lifetime closes the ingress door too, and late discovery is inert", () => {
    // Without a listener nothing reports "stopped" on its own, so installHttp
    // says it on tLib's own stop. Otherwise an outstanding IP detection lands
    // on a dead lifetime and publishes an address into it.
    const h = harness(null, noListener);
    h.state.listener("stopped");
    const notifications = h.events.length;
    h.state.resolveAddress("203.0.113.10");
    expect(h.events).toHaveLength(notifications);
    expect(h.call("GetHttpStatus")).toMatchObject({ ready: false, door: null });
    expect(h.mount()).toMatchObject({ ok: false, retryable: true });
  });

  test("a configured listener still publishes its own spelling, never the ingress one", () => {
    // The negative control for the rule above: `publicUrl` carries the
    // LISTENER's port once one is configured, so an ingress path hung off it
    // would name 7777 with a 30120 path and reach nothing.
    const h = harness("mycommunity.net");
    h.state.listener("listening", "http://127.0.0.1:7777");
    expect(h.call("GetHttpStatus").door).toBe("listener");
    expect(h.mount("/consumer")).toEqual({ ok: true, url: "https://mycommunity.net/consumer" });
    expect(h.mount("/dispatch")).toEqual({ ok: true, url: "https://mycommunity.net/dispatch" });
  });
});

describe("public-IP retry lifetime", () => {
  function discovery() {
    const h = harness(null, { listener: false, ingress: true });
    const requests: Array<(ip: string | null) => void> = [];
    const jobs = new Map<ReturnType<typeof setTimeout>, () => void>();
    const delays: number[] = [];
    let id = 0;
    const stop = detectPublicIP((ip) => h.state.resolveAddress(ip), {
      resolve: () => new Promise((resolve) => requests.push(resolve)),
      schedule: (fn, ms) => {
        const token = ++id as unknown as ReturnType<typeof setTimeout>;
        delays.push(ms);
        jobs.set(token, fn);
        return token;
      },
      cancel: (token) => {
        jobs.delete(token);
      },
    });
    const answer = async (ip: string | null) => {
      requests.shift()!(ip);
      await Promise.resolve();
      await Promise.resolve();
    };
    const next = () => {
      const [token, fn] = [...jobs][0]!;
      jobs.delete(token);
      fn();
    };
    return { ...h, requests, jobs, delays, stop, answer, next };
  }

  test("transient failure keeps resolving until a retry succeeds", async () => {
    const h = discovery();
    await h.answer(null);
    expect(h.state.snapshot().publicUrlState).toBe("resolving");
    expect(h.delays).toEqual([5000]);
    h.next();
    await h.answer("203.0.113.7");
    expect(h.state.snapshot().ready).toBe(true);
    expect(h.state.snapshot().publicUrl).toBe("http://203.0.113.7:30120");
    expect(h.jobs.size).toBe(0);
    h.stop();
  });

  test("six failures publish failure once with capped backoff", async () => {
    const h = discovery();
    for (let i = 0; i < 6; i++) {
      await h.answer(null);
      if (i < 5) h.next();
    }
    expect(h.delays).toEqual([5000, 10000, 20000, 40000, 60000]);
    expect(h.state.snapshot().publicUrlState).toBe("failed");
    expect(h.events).toHaveLength(1);
    expect(h.jobs.size).toBe(0);
    h.stop();
  });

  test("stop cancels a pending retry, including a callback already dequeued", async () => {
    const h = discovery();
    await h.answer(null);
    const queued = [...h.jobs.values()][0]!;
    h.stop();
    expect(h.jobs.size).toBe(0);
    queued();
    expect(h.requests).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  for (const ip of [null, "203.0.113.7"]) {
    test(`stop ignores an inflight result (${ip})`, async () => {
      const h = discovery();
      h.stop();
      await h.answer(ip);
      expect(h.jobs.size).toBe(0);
      expect(h.events).toHaveLength(0);
    });
  }
});

describe("what became of tlib_http_public_url", () => {
  const override = (value: string | null) =>
    new HttpReadiness(
      value,
      () => 30120,
      () => {},
      { listener: false, ingress: true }
    ).snapshot().publicUrlOverride;

  test("unset, used and rejected are three different answers", () => {
    expect(override(null)).toBe("unset");
    expect(override("https://radio.mycommunity.net")).toBe("used");
    expect(override("http://your-server-address:7777")).toBe("rejected");
    expect(override("not a url at all")).toBe("rejected");
  });

  test("a rejected value is replaced by detection, not published", () => {
    const state = new HttpReadiness(
      "your-server-address",
      () => 30120,
      () => {},
      {
        listener: false,
        ingress: true,
      }
    );
    expect(state.snapshot().publicUrl).toBeNull();
    state.resolveAddress("198.18.0.9");
    expect(state.snapshot()).toMatchObject({
      publicUrl: "http://198.18.0.9:30120",
      publicUrlDetected: true,
      publicUrlOverride: "rejected",
    });
  });
});

// The only proof from the inside that the printed address works for somebody else. A probe
// from the host to its own public address proves the router's hairpin and nothing about the
// host, which is why "Server started successfully" could print beside ERR_CONNECTION_REFUSED.
describe("reached from outside", () => {
  const ready = () => {
    const events: HttpStatus[] = [];
    const state = new HttpReadiness(
      null,
      () => 30120,
      (v) => events.push(v),
      {
        listener: false,
        ingress: true,
      }
    );
    state.resolveAddress("198.18.0.9");
    events.length = 0;
    return { state, events };
  };

  test("starts false, with no time", () => {
    expect(ready().state.snapshot()).toMatchObject({ reachedFromOutside: false, reachedAt: null });
  });

  test("loopback is this machine, in every spelling", () => {
    const { state, events } = ready();
    for (const a of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1", "localhost", "", "::"]) {
      state.noteRequestFrom(a);
    }
    state.noteRequestFrom(undefined);
    state.noteRequestFrom(42);
    expect(state.snapshot().reachedFromOutside).toBe(false);
    expect(events).toHaveLength(0);
  });

  test("this host's own public address is a self-probe, not a visitor", () => {
    const { state } = ready();
    state.noteRequestFrom("198.18.0.9");
    state.noteRequestFrom("::ffff:198.18.0.9");
    expect(state.snapshot().reachedFromOutside).toBe(false);
  });

  test("tLib's own health check is not a visitor either, whatever it arrives from", () => {
    const { state } = ready();
    state.noteRequestFrom("198.51.100.4", "tLib-HealthCheck");
    expect(state.snapshot().reachedFromOutside).toBe(false);
  });

  test("the first stranger flips it once, notifies once, and keeps no address", () => {
    const { state, events } = ready();
    state.noteRequestFrom("198.51.100.4", "Mozilla/5.0");
    state.noteRequestFrom("198.51.100.5", "Mozilla/5.0");
    const snap = state.snapshot();
    expect(snap.reachedFromOutside).toBe(true);
    expect(typeof snap.reachedAt).toBe("number");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(snap)).not.toContain("198.51.100");
  });

  test("a stopped lifetime records nothing", () => {
    const { state } = ready();
    state.listener("stopped");
    state.noteRequestFrom("198.51.100.4");
    expect(state.snapshot().reachedFromOutside).toBe(false);
  });

  test("a private LAN address is another machine", () => {
    expect(isVisitor("192.168.1.20", undefined, null)).toBe(true);
    expect(isVisitor("10.0.0.5", "Mozilla/5.0", "198.18.0.9")).toBe(true);
    expect(isVisitor("2001:db8::1", undefined, null)).toBe(true);
  });

  // The ingress door hands over FXServer's `req.address`, which may carry the peer's port
  // (HYPOTHESIS: not measured offline). Either spelling must classify the same.
  test("an address with the peer's port is judged by its host", () => {
    expect(isVisitor("127.0.0.1:51234", undefined, null)).toBe(false);
    expect(isVisitor("[::1]:51234", undefined, null)).toBe(false);
    expect(isVisitor("198.18.0.9:51234", undefined, "198.18.0.9")).toBe(false);
    expect(isVisitor("[::ffff:198.18.0.9]:51234", undefined, "198.18.0.9")).toBe(false);
    expect(isVisitor("198.51.100.4:51234", undefined, "198.18.0.9")).toBe(true);
    expect(isVisitor("[2001:db8::1]:443", undefined, null)).toBe(true);
    expect(isVisitor("2001:db8::1", undefined, null)).toBe(true);
  });
});

describe("the bridge tells the readiness who knocked", () => {
  const bridge = (note: (a: unknown, ua?: unknown) => void, logs: string[] = []) => {
    const exports = new Map<string, (...args: unknown[]) => unknown>();
    const state = new HttpReadiness(
      null,
      () => 30120,
      () => {},
      { listener: false, ingress: true }
    );
    state.resolveAddress("198.18.0.9");
    registerBridge(
      () => state.snapshot(),
      (_level, message) => logs.push(`${_level}: ${message}`),
      { exports: (n, f) => void exports.set(n, f), invokingResource: () => "tRadio" },
      note
    );
    return (name: string, ...args: unknown[]) => exports.get(name)!(...args) as any;
  };

  test("the address and user agent reach the readiness through the one export call", () => {
    const seen: unknown[][] = [];
    const call = bridge((a, ua) => seen.push([a, ua]));
    call("ResolveHttpIngress", "GET", "/tLib/", "Srv", "/tLib", "tLib", "198.51.100.4", "curl/8");
    expect(seen).toEqual([["198.51.100.4", "curl/8"]]);
  });

  test("a subscriber that throws costs the request nothing: it is still answered", () => {
    const call = bridge(() => {
      throw new Error("subscriber blew up");
    });
    const answer = call(
      "ResolveHttpIngress",
      "GET",
      "/tLib/",
      "Srv",
      "/tLib",
      "tLib",
      "198.51.100.4"
    );
    expect(answer).toBeTruthy();
    expect(answer.kind).toBeDefined();
  });

  test("a WebSocket mount on the FiveM server port is an info line about polling, not a warning", () => {
    const logs: string[] = [];
    const call = bridge(() => {}, logs);
    call("RegisterWebApp", { id: "radio", mount: "/tRadio", port: 4321, websocket: true });
    const line = logs.find((l) => l.includes("long polling"))!;
    expect(line).toBeDefined();
    expect(line.startsWith("info: ")).toBe(true);
    expect(line).toContain("tRadio's '/tRadio' panel");
    expect(line).toContain("set tlib_http_port");
    expect(logs.some((l) => l.startsWith("warn: "))).toBe(false);
  });
});
