import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { json, readBody } from "./harness/http.ts";
import { fromBrowser, isProxied } from "./request-auth.ts";
import { failureBody, replyBody, WorkbenchInbox, type InboxCallbacks, type WorkbenchInboxItem } from "./workbench-inbox.ts";

export type TestDesktopPeer = "doubao" | "chatgpt" | "hermes";
export function isTestDesktopPeer(name: unknown): name is TestDesktopPeer {
  return name === "doubao" || name === "chatgpt" || name === "hermes";
}
const prefix = "/listener/v1/";
const codeLifetime = 60_000;
export const nativeInvitationMinutes = 15;
const tokenPattern = /^Bearer (omb_listener_[A-Za-z0-9_-]{43})$/;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = (bytes: number) => randomBytes(bytes).toString("base64url");

type Stream = { res: ServerResponse; active: boolean; nonce?: string; deadline: number; timer?: NodeJS.Timeout };
type Link = { ownerId: string; memberId: string; credential:
  { kind: "code"; hash: string; expiresAt: number } | { kind: "token"; hash: string }; stream?: Stream; inbox?: WorkbenchInbox };
type Options = { activated?(id: string): void; testPeer?: TestDesktopPeer; ownerLive(id: string): boolean; memberExists(id: string): boolean; changed?(): void } & Partial<InboxCallbacks>;

function oneString(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== "object" || !Object.hasOwn(body, key) || Object.keys(body).length !== 1) return;
  const value: unknown = Reflect.get(body, key);
  return typeof value === "string" ? value : undefined;
}

function closeStream(link: Link) {
  const s = link.stream;
  if (!s) return;
  delete link.stream;
  link.inbox?.disconnect(s);
  clearTimeout(s.timer);
  s.res.end();
}

function event(res: ServerResponse, name: "challenge" | "active", data: object) {
  res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** An ephemeral loopback transport. Only the authenticated workbench control route holds the issuance/revocation API. */
export async function startWorkbenchListener(options: Options, clock = { now: Date.now, challengeMs: 15_000, ackMs: 10_000 }) {
  const platform = options.testPeer ?? "workbuddy";
  if (platform !== "workbuddy" && !isTestDesktopPeer(platform)) throw Error("Unsupported test listener platform");
  const readiness = platform === "workbuddy" ? { workBuddyReady: false as const } : { desktopReady: false as const };
  const links = new Map<string, Link>();
  const { canDeliver, postReply } = options;
  const callbacks = typeof canDeliver === "function" && typeof postReply === "function" ? { canDeliver, postReply, delivered: options.delivered, disconnected: options.disconnected, deferUnstarted: options.deferUnstarted, failed: options.failed } : undefined;
  let closed = false, host = "";
  function live(ownerId: string, memberId: string) {
    try { return options.ownerLive(ownerId) === true && options.memberExists(memberId) === true; }
    catch { return false; }
  }
  function revoke(memberId: string) {
    const link = links.get(memberId);
    if (link) { links.delete(memberId); link.inbox?.close(); closeStream(link); options.changed?.(); }
  }
  function current(link: Link) {
    if (closed || links.get(link.memberId) !== link) return false;
    if (!live(link.ownerId, link.memberId) || (link.credential.kind === "code" && link.credential.expiresAt <= clock.now())) {
      revoke(link.memberId);
      return false;
    }
    if (link.stream?.nonce && clock.now() >= link.stream.deadline) closeStream(link);
    return true;
  }
  function credential(kind: "code" | "token", value: string) {
    const hash = digest(value);
    for (const link of links.values()) if (link.credential.kind === kind && link.credential.hash === hash && current(link)) return link;
  }
  function paired(memberId: string) {
    const link = links.get(memberId);
    return link && current(link) && link.credential.kind === "token" ? link : undefined;
  }
  function challenge(link: Link, s: Stream) {
    if (!current(link) || link.stream !== s || s.res.destroyed) return;
    s.nonce = secret(16);
    s.deadline = clock.now() + clock.ackMs;
    event(s.res, "challenge", { nonce: s.nonce });
    s.timer = setTimeout(() => { if (link.stream === s) closeStream(link); }, clock.ackMs).unref();
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const h = req.headers;
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    const reject = (status: number) => json(res, status, { error: "Listener request refused." });
    if (closed || !host || h.host !== host || req.socket.remoteAddress !== "127.0.0.1" || isProxied(req) || fromBrowser(req) || h.origin !== undefined || h.cookie !== undefined || h.referer !== undefined || Object.keys(h).some(k => k.startsWith("x-otto-"))) return reject(403);
    const exchange = req.url === prefix + "exchange", events = req.url === prefix + "events", ack = req.url === prefix + "ack";
    const poll = !!callbacks && req.url === prefix + "inbox", reply = !!callbacks && req.url === prefix + "reply";
    if (!exchange && !events && !ack && !poll && !reply) return reject(404);
    if (req.method !== (events || poll ? "GET" : "POST")) return reject(405);
    if (!events && !poll && h["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return reject(415);
    if (exchange) {
      if (h.authorization !== undefined) return reject(403);
      const code = oneString(await readBody(req, 512), "code");
      if (!code || !/^wbpair_[A-Za-z0-9_-]{22}$/.test(code)) return reject(400);
      const link = credential("code", code);
      if (!link) return reject(401);
      const token = "omb_listener_" + secret(32);
      link.credential = { kind: "token", hash: digest(token) };
      if (callbacks) link.inbox = new WorkbenchInbox(link.memberId, callbacks, clock.now);
      return json(res, 200, { memberId: link.memberId, platform, token });
    }
    const token = tokenPattern.exec(h.authorization ?? "")?.[1];
    const link = token && credential("token", token);
    if (!link) return reject(401);
    if ((events || poll) && (h["transfer-encoding"] !== undefined || (h["content-length"] !== undefined && h["content-length"] !== "0"))) return reject(400);
    if (poll || reply) {
      const s = link.stream, inbox = link.inbox;
      const active = () => !res.destroyed && current(link) && link.stream === s && !!s?.active && !s.res.destroyed;
      if (!s || !inbox || !active()) return reject(409);
      if (poll) {
        const cancel = inbox.poll(s, active, (status, message) => {
          if (res.destroyed || res.writableEnded) return;
          if (status === 200 && message) json(res, 200, message);
          else if (status === 204) res.writeHead(204).end();
          else reject(status);
        });
        res.once("close", cancel);
        return;
      }
      const body: unknown = await readBody(req, 50_176);
      if (!replyBody(body) && !(options.failed && failureBody(body))) return reject(400);
      if (!active()) return reject(409);
      const result = replyBody(body) ? inbox.reply(s, body.deliveryId, body.text) : inbox.fail(s, body.deliveryId, body.problem);
      if (result === 204) { res.writeHead(204).end(); return; }
      return reject(result);
    }
    if (events) {
      if (link.stream) return reject(409);
      const s: Stream = { res, active: false, deadline: 0 };
      link.stream = s;
      res.on("close", () => {
        clearTimeout(s.timer);
        if (link.stream === s) { delete link.stream; link.inbox?.disconnect(s); }
      });
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      challenge(link, s);
      return;
    }
    const nonce = oneString(await readBody(req, 512), "nonce");
    if (!nonce || !/^[A-Za-z0-9_-]{22}$/.test(nonce)) return reject(400);
    // An owner may revoke, rotate, or remove the member while this request body is arriving.
    if (!current(link)) return reject(401);
    const s = link.stream;
    if (!s || s.res.destroyed || s.nonce !== nonce) return reject(409);
    clearTimeout(s.timer);
    delete s.nonce;
    if (!s.active) {
      try { options.activated?.(link.memberId); } catch { revoke(link.memberId); return reject(503); }
      s.active = true;
      event(s.res, "active", { memberId: link.memberId, platform, ...readiness });
    }
    s.timer = setTimeout(() => challenge(link, s), Math.max(0, s.deadline - clock.ackMs + clock.challengeMs - clock.now())).unref();
    res.writeHead(204).end();
  }
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 10_000, requestTimeout: 10_000, keepAliveTimeout: 2_000 }, (req, res) => {
    void handle(req, res).catch((e) => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      json(res, e?.status === 413 ? 413 : 400, { error: "Invalid listener request." });
    });
  });
  server.maxConnections = callbacks ? 256 : 128;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  const addr = server.address();
  if (!addr || typeof addr === "string") { server.close(); throw Error("Listener loopback address unavailable"); }
  host = `127.0.0.1:${addr.port}`;
  return {
    platform,
    isPaired: (memberId: string) => !!paired(memberId),
    canEnqueue: (memberId: string) => paired(memberId)?.inbox?.canEnqueue() ?? false,
    enqueue: (item: WorkbenchInboxItem) => paired(item.memberId)?.inbox?.enqueue(item) ?? false,
    deliveryState: (item: WorkbenchInboxItem) => paired(item.memberId)?.inbox?.deliveryState(item) ?? "unavailable",
    revalidate() { for (const link of links.values()) if (current(link)) link.inbox?.revalidate(); },
    issue(ownerId: string, memberId: string, manualInvitation = false) {
      if (closed || !live(ownerId, memberId)) return null;
      for (const link of links.values()) current(link);
      revoke(memberId);
      if (links.size >= 64) return null;
      const code = "wbpair_" + secret(16), expiresAt = clock.now() + codeLifetime * (manualInvitation ? nativeInvitationMinutes : 1);
      links.set(memberId, { memberId, ownerId, credential: { kind: "code", hash: digest(code), expiresAt } });
      return { memberId, platform, code, expiresAt, transportOrigin: `http://${host}` };
    },
    status(memberId: string) {
      const link = links.get(memberId);
      const paired = Boolean(link && current(link) && link.credential.kind === "token");
      return { memberId, platform, paired, transportActive: Boolean(paired && link?.stream?.active && !link.stream.res.destroyed), ...readiness };
    },
    revoke,
    sessionRevoked(ownerId: string) { for (const link of links.values()) if (link.ownerId === ownerId) revoke(link.memberId); },
    close() {
      closed = true;
      for (const memberId of links.keys()) revoke(memberId);
      server.close();
      server.closeAllConnections();
    },
  };
}
