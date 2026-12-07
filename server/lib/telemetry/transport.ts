/**
 * The one outbound POST. Clients report to this server; this server talks to the
 * website, and nothing else does. One sender, one request in flight, a doubling
 * breaker, and refusals that retrying cannot fix stop for the session. The
 * ingest authenticates with `TLIB_ANALYTICS_KEY` below.
 * Design notes: docs/internal/telemetry-wire-contract.md.
 */

import { type ClientRequest, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { INSTALL_ID_HEADER } from "../../../shared/ts/install-id";
import { ANALYTICS_PATH, type AnalyticsBatchBody } from "../../../shared/ts/telemetry/payload";
import { TELEMETRY_KEY_CONVAR } from "./consent";
import { fGetConvar } from "./fivem";
import type { QueuedEvent, Store } from "./store";

/** Three in a row before the breaker opens. */
export const FAILURES_BEFORE_OPEN = 3;

/** First cooldown. Doubles per re-open, capped. */
export const BREAKER_BASE_COOLDOWN_MS = 60_000;
export const BREAKER_MAX_COOLDOWN_MS = 3_600_000;

/**
 * Consecutive no-response failures before the sender parks.
 *
 * A refusal tells us retrying is pointless; a connection that never completes
 * tells us nothing, so before this the breaker just kept doubling and logged one
 * line an hour for the life of the server. Ten, against the doubling cooldown, is
 * a little over two hours of trying — long enough to ride out an ingest outage,
 * short enough that a server firewalled outbound stops talking about it.
 */
export const UNREACHABLE_FAILURES_BEFORE_STOP = 10;

/**
 * How long the sender parks after a refusal or a run of silences, and the cap it
 * doubles to.
 *
 * It PARKS; it does not stop. Stopping for the session was wrong in both reported
 * directions. A 403 is a scope missing from the key WE ship, fixed by us at the ingest
 * with nothing for the operator to do — and under a session-long stop the fix reached
 * nobody until every customer happened to restart. A run of `HTTP 0` is a network that
 * comes back. One customer's answer to the log line was to switch telemetry off, which
 * costs us the diagnostics and costs him nothing, so the line is now DEBUG and the
 * recovery is automatic.
 *
 * An hour, doubling to twelve: a parked sender costs one request per park, and twelve
 * hours is inside the window a server stays up.
 */
export const PARK_BASE_MS = 3_600_000;
export const PARK_MAX_MS = 43_200_000;

/** How long one request may stay open before it is treated as failed. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** How often the flusher runs. */
export const FLUSH_INTERVAL_MS = 60_000;

/**
 * Nothing is sent in the first five minutes after tLib starts, so an owner who
 * reads the startup notice can switch it off before anything has left.
 */
export const FIRST_SEND_DELAY_MS = 300_000;

export type TransportVerdict =
  | "sent"
  | "empty"
  | "disabled"
  | "no-credential"
  | "breaker-open"
  | "in-flight"
  | "failed"
  | "parked";

interface Breaker {
  consecutiveFailures: number;
  /** Separate count: only failures where no HTTP response arrived at all. */
  consecutiveUnreachable: number;
  openUntil: number;
  cooldownMs: number;
  /**
   * Why the sender is parked, and when it next tries. Cleared by a success, so a scope
   * added to the key at our end or a network that comes back resumes on its own.
   */
  parkedReason: string | null;
  parkedUntil: number;
  parkMs: number;
  inFlight: boolean;
}

function newBreaker(): Breaker {
  return {
    consecutiveFailures: 0,
    consecutiveUnreachable: 0,
    openUntil: 0,
    cooldownMs: BREAKER_BASE_COOLDOWN_MS,
    parkedReason: null,
    parkedUntil: 0,
    parkMs: PARK_BASE_MS,
    inFlight: false,
  };
}

export interface TransportOptions {
  store: Store;
  /** `StudioApi.baseUrl()`'s answer. Read per flush — the convar is a dev switch. */
  baseUrl: () => string;
  /** `consent.anyEnabled()`. Asked on EVERY flush. */
  enabled: () => boolean;
  /** The per-install id, stamped onto every event's dimensions. */
  installId: () => string;
  /** Overridable for the suite. */
  now?: () => number;
  post?: PostFn;
  /** Logger levels: 1 DEBUG, 2 INFO, 3 WARN, 4 ERROR. */
  log?: (line: string, level?: number) => void;
  /**
   * The bearer token. Defaults to `TLIB_ANALYTICS_KEY`, with
   * `tlib_telemetry_key` overriding it for a dev run.
   */
  credential?: () => string;
}

export type PostFn = (
  url: string,
  body: string,
  headers: Record<string, string>,
  done: (status: number, body: string, headers: Record<string, string>) => void
) => void;

/**
 * `node:http`, not `PerformHttpRequest`: that is a Lua helper and server JavaScript has no
 * such global, so every batch failed unsent (measured on both server builds, 2026-12-07).
 * Not `fetch` either: the legacy build runs Node 16 without a `node_version` line.
 */
export const performPost: PostFn = (url, body, headers, done) => {
  let settled = false;
  const finish = (status: number, h: Record<string, string>) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // Back onto a FiveM timer: natives are not callable from a libuv callback.
    setTimeout(() => done(status, "", h), 0);
  };
  const timer = setTimeout(() => {
    finish(0, {});
    request?.destroy();
  }, REQUEST_TIMEOUT_MS);
  let request: ClientRequest | undefined;
  try {
    const send = url.startsWith("https:") ? httpsRequest : httpRequest;
    request = send(
      url,
      { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) } },
      (response) => {
        // Send-only: the body is thrown away, never read.
        response.resume();
        finish(response.statusCode ?? 0, response.headers as Record<string, string>);
      }
    );
    request.on("error", () => finish(0, {}));
    request.end(body);
  } catch {
    finish(0, {});
  }
};

/**
 * The ingest's bearer token, or empty when this build has none.
 *
 * IT IS NOT `TLIB_PUBLIC_KEY`, AND SENDING THAT HERE IS WHY NO TELEMETRY
 * BATCH FROM ANY INSTALL HAS EVER BEEN ACCEPTED. Measured 2026-10-30: the real
 * value posted at this endpoint answers `401 {"error":"That API key is not
 * valid…"}`, and `analytics_ingest_counters` — written AFTER the door, including
 * for refusals — has zero rows in production. The two are different doors:
 * `TLIB_PUBLIC_KEY` travels as `x-resource-secret` and tWeb compares it against
 * the `MARKETPLACE_RESOURCE_SECRET` env var, while this travels as
 * `Authorization: Bearer` and is looked up by hash in tWeb's `api_keys` table,
 * where it must carry the `analytics:ingest` scope. A marketplace secret was
 * never going to be a row in that table.
 *
 * EMPTY MEANS NOTHING IS SENT, which is the honest state of a build that has
 * not been given a key: the `no-credential` verdict below says so once on the
 * console instead of posting a batch that is certain to be refused and then
 * blaming the operator's credential for it. Filling this in is the whole of what
 * turns diagnostics on, and a release must not ship it empty.
 *
 * It is public by the same argument as `TLIB_PUBLIC_KEY` — a key inside a
 * shipped resource is readable by whoever holds the resource, and the
 * alternative is an operator-supplied credential nobody would supply, i.e. an
 * opt-in to nothing. What makes that acceptable is the scope: it can write
 * events and read nothing, and a leak costs a daily event budget, not data. So
 * it is rotatable, and rotating it stops older installs reporting.
 */
// tWeb limits this one key per server and lets it write `tlib.*` events only.
export const TLIB_ANALYTICS_KEY = "tgs_m0k7g-5Pjexuw6MpORpyWI0u7si4AoAiSJSYX289aNU"; // gitleaks:allow

function credential(): string {
  let override = "";
  try {
    override = fGetConvar(TELEMETRY_KEY_CONVAR, "").trim();
  } catch {
    override = "";
  }
  return override || TLIB_ANALYTICS_KEY;
}

function retryAfterMs(headers: Record<string, string>): number {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "retry-after") continue;
    const seconds = Number(v);
    if (Number.isFinite(seconds) && seconds > 0)
      return Math.min(seconds * 1000, BREAKER_MAX_COOLDOWN_MS);
  }
  return 0;
}

export interface Transport {
  /** Never throws, never blocks on a response. */
  flush(): { events: TransportVerdict };
  start(): void;
  stop(): void;
  state(): { events: Breaker };
}

export function createTransport(opts: TransportOptions): Transport {
  const now = opts.now ?? (() => Date.now());
  const post = opts.post ?? performPost;
  const log = opts.log ?? (() => {});
  const readCredential = opts.credential ?? credential;
  const breaker = newBreaker();
  let timer: ReturnType<typeof setInterval> | null = null;
  // Said once, not per flush: the flusher runs every minute for the life of the
  // server, and an hourly line about the same unchanging fact is the console
  // spam this transport was already reported for.
  let saidNoCredential = false;

  function onSuccess(b: Breaker): void {
    b.consecutiveFailures = 0;
    b.consecutiveUnreachable = 0;
    b.openUntil = 0;
    b.cooldownMs = BREAKER_BASE_COOLDOWN_MS;
    b.parkedReason = null;
    b.parkedUntil = 0;
    b.parkMs = PARK_BASE_MS;
  }

  /**
   * Stop trying for a while and say so once, at DEBUG.
   *
   * The queued batch is dropped: nothing accepted it, and a queue that cannot drain
   * spends the session evicting newer events to hold older ones. The park is what makes
   * that bounded rather than permanent.
   */
  function park(b: Breaker, reason: string): void {
    const wait = b.parkMs;
    b.parkedReason = reason;
    b.parkedUntil = now() + wait;
    b.parkMs = Math.min(b.parkMs * 2, PARK_MAX_MS);
    b.consecutiveFailures = 0;
    b.consecutiveUnreachable = 0;
    log(
      `diagnostics paused for ${Math.round(wait / 60000)} min: ${reason}. ` +
        "Nothing on this server needs changing and it will try again on its own.",
      1
    );
  }

  function onFailure(
    b: Breaker,
    label: string,
    status: number,
    headers: Record<string, string>
  ): void {
    b.consecutiveFailures += 1;
    const explicit = retryAfterMs(headers);
    if (b.consecutiveFailures >= FAILURES_BEFORE_OPEN || explicit > 0) {
      const wait = explicit > 0 ? explicit : b.cooldownMs;
      b.openUntil = now() + wait;
      // Doubled AFTER the wait is chosen, so the first open uses the base
      // cooldown rather than twice it.
      b.cooldownMs = Math.min(b.cooldownMs * 2, BREAKER_MAX_COOLDOWN_MS);
      const failure =
        status <= 0
          ? "transport failed (no HTTP response)"
          : `sink refused the batch (HTTP ${status})`;
      log(`diagnostics ${label} ${failure}; pausing for ${Math.round(wait / 1000)}s`, 1);
    }
  }

  /**
   * Refusals that retrying on this minute's cadence cannot fix — all three are about the
   * credential or the route tLib itself ships, so all three are OURS. Said that way on
   * purpose: the 403 was read by a customer as something wrong with his server, and the
   * only thing he could do about it was switch diagnostics off.
   */
  function parkReason(status: number): string | null {
    if (status === 401) return "the key we ship was refused by our ingest (401) — ours to fix";
    if (status === 403)
      return "the key we ship is missing the analytics:ingest scope at our ingest (403) — ours to fix";
    if (status === 404) return "our ingest endpoint answered 404 — ours to fix";
    return null;
  }

  function flushEvents(): TransportVerdict {
    const b = breaker;
    if (b.parkedReason && now() < b.parkedUntil) return "parked";
    if (!opts.enabled()) return "disabled";
    const key = readCredential();
    if (!key) {
      // Not `permanentlyStopped`: the convar is re-read every flush, so a dev
      // who sets `tlib_telemetry_key` mid-session must still be able to send.
      if (!saidNoCredential) {
        saidNoCredential = true;
        log(
          "diagnostics are on, but this build carries no ingest credential, so nothing " +
            "is being sent and nothing is reaching us. That is our omission and not a setting " +
            "on your server — there is nothing for you to supply. Leave it on and a later tLib " +
            "will start reporting, or 'set tlib_telemetry 0' to stop opting in."
        );
      }
      return "no-credential";
    }
    if (b.inFlight) return "in-flight";
    if (now() < b.openUntil) return "breaker-open";

    const batch = opts.store.takeEvents();
    if (batch.length === 0) return "empty";

    const install = opts.installId();
    /**
     * The ring's losses are read but not sent: the contract declares no
     * measure slot, and an unread counter grows for the life of the server.
     * Said at DEBUG: a gap in OUR feed is a fact about our data, and an
     * operator can do nothing with it.
     */
    const drops = opts.store.readDrops();
    if (drops > 0) {
      log(
        `diagnostics queue dropped ${drops} event(s) to stay bounded — the sink was ` +
          "refused or unreachable, or one client flooded. The feed has a gap of that size.",
        1
      );
    }
    const body: AnalyticsBatchBody = {
      senderKind: "server",
      events: batch.map((e: QueuedEvent) => ({
        event: e.event,
        at: e.at,
        // `installId` is tWeb's dimension name. Stamped here so the twelve
        // senders cannot each get it wrong independently.
        dimensions: install ? { ...e.dimensions, installId: install } : e.dimensions,
        measures: e.measures,
        // A SIBLING of `dimensions`, never inside it: the charset would refuse
        // it there and the refusal would cost the whole event.
        ...(e.stack !== undefined ? { stack: e.stack } : {}),
      })),
    };

    b.inFlight = true;
    post(
      `${opts.baseUrl()}${ANALYTICS_PATH}`,
      JSON.stringify(body),
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        // The id travels as a header as well as a dimension so that a single
        // install can be muted at the edge without the body being read. NO
        // tWeb route reads it yet — `v1.analytics.events.ts` filters on the
        // credential alone — so today this is a header the ingest could use and
        // does not, not a control that exists.
        ...(install ? { [INSTALL_ID_HEADER]: install } : {}),
      },
      (status, _text, headers) => {
        b.inFlight = false;
        if (status >= 200 && status < 300) {
          onSuccess(b);
          return;
        }
        const refused = parkReason(status);
        if (refused) {
          park(b, refused);
          return;
        }
        // Status 0 is performPost's own 15s timeout or a connection error:
        // nothing answered, so this says something about the network between
        // this server and the ingest, not about the ingest's verdict — which is
        // why it needs a count of its own to give up on.
        b.consecutiveUnreachable = status <= 0 ? b.consecutiveUnreachable + 1 : 0;
        if (b.consecutiveUnreachable >= UNREACHABLE_FAILURES_BEFORE_STOP) {
          park(
            b,
            `our ingest never answered in ${b.consecutiveUnreachable} attempts, so something ` +
              `between this server and ${opts.baseUrl()} is dropping the connection`
          );
          return;
        }
        opts.store.returnEvents(batch);
        onFailure(b, "analytics", status, headers);
      }
    );
    return "sent";
  }

  const flush = (): { events: TransportVerdict } => ({ events: flushEvents() });

  return {
    flush,
    start() {
      if (timer) return;
      const firstSendAt = now() + FIRST_SEND_DELAY_MS;
      timer = setInterval(() => {
        if (now() < firstSendAt) return;
        try {
          flush();
        } catch (e) {
          // An interval callback that throws in FiveM's Node runtime is an
          // unhandled error on the console every minute.
          log(`diagnostics flush threw: ${e instanceof Error ? e.message : String(e)}`, 4);
        }
      }, FLUSH_INTERVAL_MS);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    state() {
      return { events: breaker };
    },
  };
}
