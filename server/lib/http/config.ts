// Router configuration. tLib has no config file; deployment-specific values are
// FiveM convars read at boot:
//
//   set tlib_http_port        7777        # bind a listener on this port
//   set tlib_http_host        "0.0.0.0"   # bind address
//   set tlib_http_public_url  ""          # the address clients should be told
//
// `set`, not `setr`: all three are server-side only through GetConvar, so
// replicating them would only widen what the server tells the world about its
// own networking. The public URL still reaches clients, resolved server-side
// and sent as a value, not as the raw convar.
//
// Binding a listener is opt-in. With neither port nor host set, the only door is
// the FiveM server port ingress (sv_http_ingress.lua), which needs no firewall
// rule, no NAT forward and no convar — so a fresh install works untouched. Set
// either convar and the listener binds exactly as it always has.
//
// tlib_http_public_url is the one an operator has to think about — tLib can't
// know what address reaches it from outside. Unset auto-detects the public IP;
// public-url.ts has the inference rules.
//
// 7777 is tRadio's historical port, which is why it is still what a host-only
// configuration binds: every customer who had tLib binding before already has
// that number open in the firewall and forwarded in NAT.

import { fGetConvar } from "./fivem";

const DEFAULT_PORT = 7777;
const DEFAULT_HOST = "0.0.0.0";

export interface HttpConfig {
  host: string;
  /** null when no listener is wanted; the ingress is then the only door. */
  port: number | null;
  /**
   * True when `port` came from the host-only default rather than from
   * `tlib_http_port`. An operator who set only the host did not ask for 7777
   * and has no reason to expect it, so `index.ts` says the number out loud.
   */
  portImplied: boolean;
  publicUrlOverride: string | null;
  /** Upstream connect + header timeout. Bodies may stream indefinitely. */
  upstreamTimeoutMs: number;
  /** Hard cap on concurrent sockets, to bound socket exhaustion. */
  maxConnections: number;
}

export interface BootNotice {
  level: "info" | "warn" | "error";
  message: string;
}

/**
 * What the boot log says about the CONFIGURATION itself, apart from how the binds go.
 * Pure so a test can state the exact line for each combination: these are the lines an
 * operator reads when a panel does not answer, and each one names the convar to delete or
 * set, because "usually hairpin NAT" taught nobody anything.
 */
export function bootNotices(cfg: HttpConfig, ingressEnabled: boolean): BootNotice[] {
  const notices: BootNotice[] = [];
  if (cfg.portImplied) {
    notices.push({
      level: "warn",
      message:
        `'tlib_http_host' is set with no 'tlib_http_port', so tLib will attempt to bind a listener on ` +
        `${cfg.port} and resources mounted behind it will print that port, not the FiveM ` +
        `server port. Remove 'tlib_http_host' to serve everything on the FiveM server port ` +
        `instead, or set 'tlib_http_port' to say which port you meant.`,
    });
  }
  if (cfg.port === null && !ingressEnabled) {
    notices.push({
      level: "error",
      message:
        "'tlib_http_ingress' is false and 'tlib_http_port' is unset, so tLib has no door: " +
        "the hub and every resource behind it are unreachable. Delete 'tlib_http_ingress false' " +
        "to serve on the FiveM server port, which needs no firewall rule, no port forward and " +
        "nothing from your host. Only set 'tlib_http_port' instead if your host has given this " +
        "server a second port.",
    });
  }
  // The combination a game host's operator ends up with by copying the "old boundary"
  // docs: the door that needs nothing is off and the one that needs a port the host never
  // gave them is on. One customer spent two weeks on it and was advised to add a Windows
  // firewall rule on a managed host with no shell. WARN, not info: both convars are set
  // and valid, so nothing else in the log looks wrong, and the operator's own reading of
  // their server.cfg is that they asked for the panel to work.
  if (cfg.port !== null && !ingressEnabled) {
    notices.push({
      level: "warn",
      message:
        `'tlib_http_ingress false' and 'tlib_http_port ${cfg.port}' contradict each other, and ` +
        `'tlib_http_ingress false' is the one that wins: the FiveM server port serves nothing, ` +
        `so port ${cfg.port} is the only door and your host must have given ${cfg.port} to this ` +
        `server. On a shared or managed game host it almost certainly has not. Delete BOTH lines ` +
        `from server.cfg and restart: everything is then served on the FiveM server port, the one ` +
        `players already connect to, and no port needs opening.`,
    });
  }
  return notices;
}

/** A config that binds, which is the only kind `Router` can start. */
export type BoundHttpConfig = HttpConfig & { port: number };

/** `getConvar` is injected only by `config.test.ts`; nothing else passes it. */
export function resolveConfig(getConvar = fGetConvar): HttpConfig {
  const host = strConvar(getConvar, "tlib_http_host", "");
  const port = intConvar(getConvar, "tlib_http_port");
  return {
    host: host || DEFAULT_HOST,
    // A bind address is an instruction to bind: an operator who set only the
    // host has said where the listener goes, not whether to have one.
    port: port ?? (host ? DEFAULT_PORT : null),
    portImplied: port === null && host !== "",
    publicUrlOverride: strConvar(getConvar, "tlib_http_public_url", "") || null,
    upstreamTimeoutMs: 30_000,
    maxConnections: 1024,
  };
}

/**
 * null only when the convar is unset. A value that is set but unusable still
 * binds, on the default port: a typo is an operator who wants a listener, and
 * reading it as "no listener" would silently take the port away instead.
 */
function intConvar(getConvar: typeof fGetConvar, name: string): number | null {
  try {
    const raw = getConvar(name, "");
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
  } catch {
    return null;
  }
}

function strConvar(getConvar: typeof fGetConvar, name: string, fallback: string): string {
  try {
    return getConvar(name, fallback);
  } catch {
    return fallback;
  }
}
