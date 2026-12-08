/**
 * The transport, and the offline rule.
 *
 * `tWeb` MUST BE ABLE TO GO TOTALLY OFFLINE. That is not a nice-to-have in
 * this estate — it is the standing rule, and the cost of breaking it lands on
 * customers' game servers rather than on us. What it means for an outbound
 * sender is four properties, and each of the four has an obvious implementation
 * that gets it wrong:
 *
 *   1. one request in flight, ever — otherwise a slow sink turns a fixed
 *      interval into unbounded concurrency;
 *   2. a bounded number of attempts while the sink is down — otherwise "the
 *      website is down for a day" is 1,440 requests per customer server;
 *   3. a refusal that retrying cannot fix parks the sender — 401/403/404 — otherwise a
 *      missing credential IS the retry storm. It parks and does not stop: 401/403/404 are
 *      all faults in the key or the route WE ship, so a session-long stop meant our own
 *      fix reached nobody until every customer happened to restart;
 *   4. a refusal that cannot be fixed by retrying drops its batch rather than
 *      requeueing it, otherwise the queue can never drain and the ring spends
 *      the session evicting newer events to hold events nothing will accept.
 *
 * AND NOTHING HERE MAY BLOCK. Every assertion below drives the real
 * callback-based shape rather than an `await`ed one. The sender itself is run
 * against a real socket at the end: a stubbed one is how a POST that could never
 * leave a server stayed green.
 */

import { describe, expect, test } from "bun:test";
import { createStore } from "../../server/lib/telemetry/store";
import {
  BREAKER_BASE_COOLDOWN_MS,
  BREAKER_MAX_COOLDOWN_MS,
  createTransport,
  FAILURES_BEFORE_OPEN,
  PARK_BASE_MS,
  type PostFn,
  performPost,
  TLIB_ANALYTICS_KEY,
  UNREACHABLE_FAILURES_BEFORE_STOP,
} from "../../server/lib/telemetry/transport";
import { TLIB_PUBLIC_KEY } from "../../shared/ts/marketplace/catalogue";

interface Sent {
  url: string;
  body: string;
  headers: Record<string, string>;
}

function harness(opts: { enabled?: boolean; credential?: string; install?: string } = {}) {
  let now = 1_000_000;
  const sent: Sent[] = [];
  const pending: Array<(status: number, body: string, headers: Record<string, string>) => void> =
    [];
  const logs: string[] = [];
  // Levels too: a transport failure the operator can do nothing about must not reach a
  // level the console prints, and the last version of this suite could not tell.
  const levels: number[] = [];
  const store = createStore(() => now);

  const post: PostFn = (url, body, headers, done) => {
    sent.push({ url, body, headers });
    pending.push(done);
  };

  const transport = createTransport({
    store,
    baseUrl: () => "https://example.invalid",
    enabled: () => opts.enabled !== false,
    installId: () => opts.install ?? "abcdefghijklmnopqrstuvwxy",
    credential: () => opts.credential ?? "test-key",
    now: () => now,
    post,
    log: (line, level) => {
      logs.push(line);
      levels.push(level ?? 2);
    },
  });

  return {
    store,
    transport,
    sent,
    logs,
    levels,
    advance: (ms: number) => {
      now += ms;
    },
    /** Answer the oldest open request. */
    answer(status: number, headers: Record<string, string> = {}) {
      const done = pending.shift();
      if (!done) throw new Error("no request was open");
      done(status, "", headers);
    },
    open: () => pending.length,
  };
}

const event = (n: number) => ({
  event: "tlib.error_reported",
  at: n,
  dimensions: { fingerprint: "00000001" },
  measures: { causeDepth: 0 },
});

describe("the happy path", () => {
  test("one POST carries the whole batch to the analytics ingest", () => {
    const h = harness();
    for (let i = 0; i < 40; i += 1) h.store.accept(0, [event(i)]);
    expect(h.transport.flush().events).toBe("sent");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe("https://example.invalid/api/v1/analytics/events");
    const body = JSON.parse(h.sent[0]?.body ?? "{}");
    // `server`, because the game server is what posts. The consequence is
    // that tWeb drops `sessionKey` for a server sender, which is why the
    // per-install id travels as a DIMENSION and no session key is sent at all.
    expect(body.senderKind).toBe("server");
    expect(body.events).toHaveLength(40);
    expect(body.sessionKey).toBeUndefined();
    expect(body.subjectKey).toBeUndefined();
  });

  test("the install id is stamped onto every event, under tWeb's name", () => {
    const h = harness({ install: "zzzzzzzzzzzzzzzzzzzzzzzzz" });
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    const body = JSON.parse(h.sent[0]?.body ?? "{}");
    // `installId`, not `install`. A dimension name the taxonomy does not
    // declare is not a renamed column, it is no column.
    expect(body.events[0].dimensions.installId).toBe("zzzzzzzzzzzzzzzzzzzzzzzzz");
  });

  test("an absent install id leaves the dimension OUT rather than empty", () => {
    const h = harness({ install: "" });
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    const body = JSON.parse(h.sent[0]?.body ?? "{}");
    expect("installId" in body.events[0].dimensions).toBe(false);
  });

  test("⚠️ a `stack` travels as a SIBLING of dimensions, never inside it", () => {
    const h = harness();
    h.store.accept(0, [{ ...event(1), stack: "TypeError: x" }] as never);
    h.transport.flush();
    const body = JSON.parse(h.sent[0]?.body ?? "{}");
    expect(body.events[0].stack).toBe("TypeError: x");
    expect(body.events[0].dimensions.stack).toBeUndefined();
  });

  test("the credential travels as a bearer token", () => {
    const h = harness({ credential: "k1" });
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    expect(h.sent[0]?.headers.Authorization).toBe("Bearer k1");
  });

  test("⚠️ the shipped credential is NEVER the marketplace secret", () => {
    /**
     * The defect this guards is not hypothetical and not cheap: the transport
     * shipped `TLIB_PUBLIC_KEY` as its bearer token, which is the
     * `x-resource-secret` the marketplace door compares against an env var and
     * has never been a row in tWeb's `api_keys` table. Every batch any install
     * ever sent was refused 401, measured against production on 2026-10-30, and
     * the two credentials being adjacent string constants is exactly how it
     * happened. Empty is allowed — a build with no key sends nothing and says so
     * — but the marketplace secret must never come back.
     */
    expect(TLIB_ANALYTICS_KEY).not.toBe(TLIB_PUBLIC_KEY);
  });

  test("⚠️ the ring's losses are SAID OUT LOUD, because there is no slot to send them in", () => {
    /**
     * An earlier draft added a `queueDropped` measure to the first event of a
     * batch. The taxonomy declares no such measure, and an undeclared measure is
     * dropped — so the number would have looked sent and arrived nowhere, which
     * is the worst of the three options. It goes to the server console instead,
     * where an operator investigating a gap would look, and the counter is still
     * READ so it cannot grow for the life of the server.
     */
    const h = harness();
    for (let i = 0; i < 520; i += 1) h.store.accept(0, [event(i)]);
    h.transport.flush();
    const body = JSON.parse(h.sent[0]?.body ?? "{}");
    expect(body.events[0].measures.queueDropped).toBeUndefined();
    expect(h.logs.join(" ")).toContain("dropped");
  });

  test("an empty queue sends nothing at all", () => {
    const h = harness();
    expect(h.transport.flush().events).toBe("empty");
    expect(h.sent).toHaveLength(0);
  });
});

describe("the gates", () => {
  test("consent off sends nothing, and is asked on EVERY flush", () => {
    const h = harness({ enabled: false });
    h.store.accept(0, [event(1)]);
    expect(h.transport.flush().events).toBe("disabled");
    expect(h.sent).toHaveLength(0);
  });

  test("no credential sends nothing — and that is the shipped default today", () => {
    const h = harness({ credential: "" });
    h.store.accept(0, [event(1)]);
    expect(h.transport.flush().events).toBe("no-credential");
    expect(h.sent).toHaveLength(0);
    // Once, however long the server runs: the flusher is a one-minute interval
    // and the fact never changes within a session.
    h.transport.flush();
    h.transport.flush();
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain("no ingest credential");
  });

  test("a second flush while one is in flight is SKIPPED, not queued", () => {
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.store.accept(0, [event(2)]);
    expect(h.transport.flush().events).toBe("in-flight");
    expect(h.sent).toHaveLength(1);
  });
});

describe("the breaker", () => {
  test("two failures do not open it; the third does", () => {
    const h = harness();
    for (let i = 0; i < FAILURES_BEFORE_OPEN; i += 1) {
      h.store.accept(0, [event(i)]);
      expect(h.transport.flush().events).toBe("sent");
      h.answer(500);
    }
    expect(h.sent).toHaveLength(FAILURES_BEFORE_OPEN);
    // Now it is open.
    expect(h.transport.flush().events).toBe("breaker-open");
  });

  test("a failed batch is requeued, so nothing is lost to one 500", () => {
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(500);
    expect(h.store.size().events).toBe(1);
  });

  test("the cooldown DOUBLES each re-open, so a day of downtime is ~30 requests", () => {
    const h = harness();
    const open = () => {
      for (let i = 0; i < FAILURES_BEFORE_OPEN; i += 1) {
        h.store.accept(0, [event(i)]);
        h.transport.flush();
        if (h.open() > 0) h.answer(500);
      }
    };
    open();
    expect(h.transport.state().events.cooldownMs).toBe(BREAKER_BASE_COOLDOWN_MS * 2);
    h.advance(BREAKER_BASE_COOLDOWN_MS);
    open();
    expect(h.transport.state().events.cooldownMs).toBe(BREAKER_BASE_COOLDOWN_MS * 4);
  });

  test("a success resets the failure count and the cooldown", () => {
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(500);
    expect(h.transport.state().events.consecutiveFailures).toBe(1);
    h.transport.flush();
    h.answer(202);
    expect(h.transport.state().events.consecutiveFailures).toBe(0);
    expect(h.transport.state().events.cooldownMs).toBe(BREAKER_BASE_COOLDOWN_MS);
  });

  test("Retry-After opens the breaker on the FIRST 429 and is obeyed", () => {
    // The ingest answers 429 with Retry-After: 60. Ignoring it and retrying
    // twice more before opening is how a rate limit becomes a ban.
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(429, { "Retry-After": "120" });
    expect(h.transport.flush().events).toBe("breaker-open");
    h.advance(119_000);
    expect(h.transport.flush().events).toBe("breaker-open");
    h.advance(2_000);
    expect(h.transport.flush().events).toBe("sent");
  });

  test("a timeout — status 0 — is a failure like any other", () => {
    // The wrapper supplies a timeout: a callback that never fires would leave
    // `inFlight` true for the life of the server and the transport silently dead.
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(0);
    expect(h.transport.state().events.consecutiveFailures).toBe(1);
    expect(h.store.size().events).toBe(1);
  });
});

describe("refusals park the sender, and it heals itself", () => {
  for (const status of [401, 403, 404]) {
    test(`HTTP ${status} parks rather than stopping for the session`, () => {
      const h = harness();
      h.store.accept(0, [event(1)]);
      h.transport.flush();
      h.answer(status);
      expect(h.transport.state().events.parkedReason).toBeTruthy();
      expect(h.transport.flush().events).toBe("parked");
      // The batch is DROPPED rather than requeued. A refused batch in the queue is a
      // queue that can never drain and a ring that spends the session evicting newer
      // events to hold events nothing accepted.
      expect(h.store.size().events).toBe(0);
      // All three are ours, and the line says so: a customer read the 403 as a fault on
      // his own server and switched diagnostics off, which is the one outcome that costs
      // us anything.
      expect(h.logs.join("\n")).toContain("ours to fix");
      expect(Math.max(...h.levels)).toBe(1);
    });
  }

  // The property the session-long stop did not have. 403 was a scope missing from the key
  // we ship: adding it is a change at OUR ingest, and until this the fix reached an install
  // only when its operator happened to restart the resource.
  test("a park expires and a now-accepted batch clears it, with no restart", () => {
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(403);
    expect(h.transport.flush().events).toBe("parked");

    h.advance(PARK_BASE_MS);
    h.store.accept(0, [event(2)]);
    expect(h.transport.flush().events).toBe("sent");
    h.answer(200);
    expect(h.transport.state().events.parkedReason).toBeNull();

    // And it is fully recovered, not merely unparked once.
    h.store.accept(0, [event(3)]);
    expect(h.transport.flush().events).toBe("sent");
  });

  test("a second park waits longer than the first", () => {
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(403);

    h.advance(PARK_BASE_MS);
    h.store.accept(0, [event(2)]);
    expect(h.transport.flush().events).toBe("sent");
    h.answer(403);

    // One base park is no longer enough to wake it: a sink that keeps refusing is asked
    // less and less often, rather than once an hour for the life of the server.
    h.advance(PARK_BASE_MS);
    h.store.accept(0, [event(3)]);
    expect(h.transport.flush().events).toBe("parked");
    h.advance(PARK_BASE_MS);
    expect(h.transport.flush().events).toBe("sent");
  });

  test(`${UNREACHABLE_FAILURES_BEFORE_STOP} answers that never arrive park too, and name the hop`, () => {
    // The case a status code cannot express. A sink that TIMES OUT reports status 0
    // forever, so without this the breaker just doubled to its hour cap and logged one
    // line an hour for the life of the server — the shape a customer reported.
    const h = harness();
    for (let i = 0; i < UNREACHABLE_FAILURES_BEFORE_STOP; i += 1) {
      h.advance(BREAKER_MAX_COOLDOWN_MS);
      h.store.accept(0, [event(i)]);
      expect(h.transport.flush().events).toBe("sent");
      h.answer(0);
    }
    expect(h.transport.state().events.parkedReason).toBeTruthy();
    expect(h.transport.flush().events).toBe("parked");
    expect(h.store.size().events).toBe(0);
    expect(h.logs.join("\n")).toContain("https://example.invalid");
    // Nothing tells the operator to turn diagnostics off any more: that was the
    // instruction a customer followed, and it costs us the diagnostics.
    expect(h.logs.join("\n")).not.toContain("tlib_telemetry false");
    expect(Math.max(...h.levels)).toBe(1);
  });

  test("a network that comes back resumes on its own after the park", () => {
    const h = harness();
    for (let i = 0; i < UNREACHABLE_FAILURES_BEFORE_STOP; i += 1) {
      h.advance(BREAKER_MAX_COOLDOWN_MS);
      h.store.accept(0, [event(i)]);
      h.transport.flush();
      h.answer(0);
    }
    expect(h.transport.flush().events).toBe("parked");
    h.advance(PARK_BASE_MS);
    h.store.accept(0, [event(99)]);
    expect(h.transport.flush().events).toBe("sent");
    h.answer(200);
    expect(h.transport.state().events.parkedReason).toBeNull();
  });

  test("one 500 in the middle resets the unreachable count, because the sink answered", () => {
    const h = harness();
    for (let i = 0; i < UNREACHABLE_FAILURES_BEFORE_STOP - 1; i += 1) {
      h.store.accept(0, [event(i)]);
      h.transport.flush();
      h.answer(0);
      h.advance(BREAKER_MAX_COOLDOWN_MS);
    }
    h.store.accept(0, [event(99)]);
    h.transport.flush();
    h.answer(500);
    h.advance(BREAKER_MAX_COOLDOWN_MS);
    h.transport.flush();
    h.answer(0);
    expect(h.transport.state().events.parkedReason).toBeNull();
  });

  test("it says why, once, and never above DEBUG", () => {
    const h = harness();
    h.store.accept(0, [event(1)]);
    h.transport.flush();
    h.answer(401);
    expect(h.logs.join("\n")).toContain("401");
    expect(h.levels.every((l) => l === 1)).toBe(true);
  });
});

describe("one endpoint, and an earlier draft had two", () => {
  test("⚠️ nothing is posted anywhere but the analytics ingest", () => {
    /**
     * The text half of a report was going to a `/api/v1/diagnostics/reports`
     * that would have had to be built, with its own breaker so an unbuilt
     * endpoint could not take down the one that works. It is gone: the ingest
     * takes a top-level `stack` on `tlib.error_reported` and keeps one readable
     * copy per `(day, stackHash)`. Asserted rather than assumed, because a
     * second POST to a route that does not exist is a 404 per batch forever and
     * the breaker would hide it.
     */
    const h = harness();
    h.store.accept(0, [{ ...event(1), stack: "TypeError: x" }] as never);
    h.transport.flush();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe("https://example.invalid/api/v1/analytics/events");
  });
});

test("backoff distinguishes no response from an HTTP refusal", () => {
  for (const status of [0, 429, 500, 502]) {
    const h = harness();
    for (let i = 0; i < 3; i++) {
      h.store.accept(0, [event(i)]);
      h.transport.flush();
      h.answer(status);
    }
    expect(h.logs.at(-1)).toContain(
      status === 0
        ? "transport failed (no HTTP response)"
        : `sink refused the batch (HTTP ${status})`
    );
    expect(h.logs.at(-1)).not.toContain("unreachable");
  }
});

describe("the real sender", () => {
  const send = (url: string) =>
    new Promise<number>((resolve) =>
      performPost(url, "{}", { Authorization: "Bearer k" }, resolve)
    );

  test("posts over a socket and answers with the status", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push(req.method, req.headers.get("authorization") ?? "", await req.text());
        return new Response(null, { status: 202 });
      },
    });
    try {
      expect(await send(server.url.href)).toBe(202);
      expect(seen).toEqual(["POST", "Bearer k", "{}"]);
    } finally {
      server.stop(true);
    }
  });

  test("nothing listening is status 0, not a throw", async () => {
    expect(await send("http://127.0.0.1:1/")).toBe(0);
    expect(await send("not a url")).toBe(0);
  });
});
