// The single externally-bound listener: one port for the whole server, `/` is
// the hub, every other path belongs to a registered mount. Only started when
// `tlib_http_port` or `tlib_http_host` asks for it — see `config.ts`.
//
// Mount selection goes through the registry and nothing else. Neither the Host
// header nor an absolute-form request target influences which upstream is
// chosen — that is what separates a router from an open relay.
//
// `Router`, `proxy` and `registry` touch no FiveM global — load-bearing, since
// it's why `router.test.ts` can stand a real listener in front of a real
// upstream. Anything here that needs the runtime gets injected by `index.ts`
// rather than imported.

import type { IncomingMessage, ServerResponse } from "node:http";
import * as http from "node:http";
import type { Duplex } from "node:stream";
import type { BoundHttpConfig } from "./config";
import { badGatewayPage, notFoundPage, renderIndex } from "./hub";
import { forwardPath, normalizePath, samePath } from "./paths";
import { type Log, proxyRequest, proxyUpgrade } from "./proxy";
import { hubDestinations, list, match, matchLegacy } from "./registry";
import type { ListenerState } from "./status";

export class Router {
  private server: http.Server | null = null;

  constructor(
    private readonly cfg: BoundHttpConfig,
    private readonly serverName: () => string,
    private readonly log: Log,
    // Returning true means the caller has already explained this state to the
    // operator and the generic log below would contradict it. The only case
    // today is `tlib_http_port` set to the FiveM server port with the ingress
    // on: the bind fails EADDRINUSE, but the hub IS reachable on that port, so
    // "the hub and every resource behind it will be unreachable" is false.
    // Measured 2026-11-25: that config answered 200 on /tLib while printing the
    // unreachable error.
    private readonly onState: (
      state: ListenerState,
      localUrl: string | null,
      error: string | null
    ) => boolean | void = () => {},
    private readonly onPeer: (address: unknown, userAgent?: unknown) => void = () => {}
  ) {}

  start(): void {
    if (this.server) return;

    const server = http.createServer();
    server.maxConnections = this.cfg.maxConnections;

    server.on("request", (req, res) => this.onRequest(req, res));
    server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (this.server !== server) return;
      if (this.onState("failed", null, err.message) === true) return;
      if (err.code === "EADDRINUSE") {
        this.log(
          "error",
          `port ${this.cfg.port} is already in use — the hub and every resource ` +
            `behind it will be unreachable. Delete 'tlib_http_port' and 'tlib_http_host' to ` +
            `serve everything on the FiveM server port instead, which needs no free port, or ` +
            `set 'tlib_http_port' to one your host has given this server.`
        );
      } else {
        this.log("error", `listener error: ${err.message}`);
      }
    });

    server.on("listening", () => {
      if (this.server !== server) {
        server.close();
        return;
      }
      const address = server.address();
      if (!address || typeof address === "string") {
        this.onState("failed", null, "Listener address unavailable");
        return;
      }
      const host =
        address.address === "0.0.0.0"
          ? "127.0.0.1"
          : address.address === "::"
            ? "::1"
            : address.address;
      const localUrl = `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
      // No `listening on <addr>:<port>` line: the banner's Hub row already
      // carries the URL an operator actually uses. A bind failure still logs.
      this.onState("listening", localUrl, null);
    });

    this.server = server;
    this.onState("starting", null, null);
    try {
      server.listen(this.cfg.port, this.cfg.host);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.onState("failed", null, message);
      this.log("error", `listener error: ${message}`);
    }
  }

  stop(): void {
    if (!this.server) return;
    this.server.close();
    this.server = null;
    this.onState("stopped", null, null);
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    this.onPeer(req.socket.remoteAddress, req.headers["user-agent"]);
    const raw = req.url ?? "/";

    // Absolute-form request target (`GET http://host/ HTTP/1.1`), legal only for
    // a forward proxy — which this explicitly is not.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      this.send(res, 400, "Bad Request");
      return;
    }

    const qIndex = raw.indexOf("?");
    const search = qIndex === -1 ? "" : raw.slice(qIndex);
    const pathname = normalizePath(raw);

    if (pathname === null) {
      this.send(res, 400, "Bad Request");
      return;
    }

    res.setHeader("X-Content-Type-Options", "nosniff");

    if (pathname === "/") {
      this.serveHub(req, res);
      return;
    }

    const mount = match(pathname);
    if (!mount) {
      // A path an app used to be mounted at. 301 rather than 404 so a bookmark
      // or a published link survives the app being renamed.
      const moved = matchLegacy(pathname);
      if (moved) {
        res.writeHead(301, {
          location: `${moved.to.mount}${pathname.slice(moved.from.length)}${search}`,
        });
        res.end();
        return;
      }
      this.sendHtml(res, 404, notFoundPage(pathname));
      return;
    }

    // An app whose entry point is not its root declares where to go: PocketBase
    // serves nothing at "/" and its admin UI at "/_/", so the bare mount would
    // otherwise answer with a JSON 404 that reads like a broken router. 302 and
    // not 301 — the entry point is the app's to change, and a cached permanent
    // redirect would outlive the decision.
    if (mount.index && (samePath(pathname, mount.mount) || samePath(pathname, `${mount.mount}/`))) {
      res.writeHead(302, { location: `${mount.mount}${mount.index}${search}` });
      res.end();
      return;
    }

    // `/db` and `/db/` are the same resource, but only the second lets a browser
    // resolve the app's relative URLs. Stripping mounts only: an un-stripped
    // upstream sees the path verbatim and makes this call itself.
    if (samePath(pathname, mount.mount) && mount.kind === "proxy" && mount.stripPrefix) {
      res.writeHead(301, { location: `${mount.mount}/${search}` });
      res.end();
      return;
    }

    if (mount.kind === "inprocess") {
      if (!mount.onRequest) {
        this.sendHtml(res, 502, badGatewayPage(mount));
        return;
      }
      mount.onRequest(req, res, forwardPath(pathname, mount.mount, true));
      return;
    }

    proxyRequest(
      req,
      res,
      mount,
      forwardPath(pathname, mount.mount, mount.stripPrefix),
      search,
      this.cfg,
      this.log
    );
  }

  /**
   * The front door counts visible destinations, independently of exposure.
   *
   * GET/HEAD only. This listener binds `0.0.0.0` by default and is
   * unauthenticated (`hub.ts`), with no auth primitive in this tree to gate a
   * writer with — never add a POST handler here.
   */
  private serveHub(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    const mounts = list();
    const destinations = hubDestinations(mounts);
    // Visibility changes on a resource restart, so the single-app redirect must
    // never be cached. Only canonical registry paths reach here.
    res.setHeader("Cache-Control", "no-store");
    if (destinations.length === 1) {
      res.writeHead(302, { location: destinations[0].path });
      res.end();
      return;
    }
    const html = renderIndex(mounts, this.serverName());
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
    });
    res.end(req.method === "HEAD" ? undefined : html);
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // The HTTP server removes its own 'error' listener before handing an upgrade over, so
    // from here the socket has none until somebody downstream adds one. A caller that
    // resets under one of the refusals below was an unhandled 'error' event.
    socket.on("error", () => socket.destroy());

    const raw = req.url ?? "/";
    const qIndex = raw.indexOf("?");
    const search = qIndex === -1 ? "" : raw.slice(qIndex);
    const pathname = normalizePath(raw);

    if (pathname === null) {
      socket.destroy();
      return;
    }

    const mount = match(pathname);
    if (!mount) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }

    if (mount.kind === "inprocess") {
      if (!mount.onUpgrade) {
        socket.end("HTTP/1.1 501 Not Implemented\r\n\r\n");
        return;
      }
      mount.onUpgrade(req, socket, head);
      return;
    }

    if (!mount.websocket) {
      socket.end("HTTP/1.1 501 Not Implemented\r\n\r\n");
      return;
    }

    proxyUpgrade(
      req,
      socket,
      head,
      mount,
      forwardPath(pathname, mount.mount, mount.stripPrefix),
      search,
      this.cfg,
      this.log
    );
  }

  private send(res: ServerResponse, code: number, text: string): void {
    res.writeHead(code, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  }

  private sendHtml(res: ServerResponse, code: number, html: string): void {
    res.writeHead(code, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
    });
    res.end(html);
  }
}
