import type { IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fromOwnPage, isProxied, type RequestAuth } from "./request-auth.ts";

/** The enrolled desktop window proves itself with the token main hands the server, not by page shape: the stock UI and ours differ. */
export function desktopWindowRequest(req: IncomingMessage, token: string | undefined) {
  if (!token) return false;
  const presented = req.headers["x-openmausbot-desktop-owner"];
  if (typeof presented !== "string" || presented.length !== token.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(token)) && fromOwnPage(req);
}

export function localWorkbenchPage(req: IncomingMessage, port: number) {
  const host = `127.0.0.1:${port}`, origin = `http://${host}`;
  if (req.headers.host !== host || !req.socket.remoteAddress || isProxied(req) || req.headers.authorization !== undefined || req.headers["x-otto-companion"] !== undefined) return false;
  if (req.headers["sec-fetch-site"] !== "same-origin" || req.headers["sec-fetch-dest"] !== "empty" || (req.headers.origin !== undefined && req.headers.origin !== origin)) return false;
  try { const source = new URL(req.headers.referer ?? ""); return source.origin === origin && source.pathname === "/"; } catch { return false; }
}

// A browser cookie, loopback owner, or desktop capability alone does not identify the enrolled Electron window.
export function enrolledWorkbenchOwner(auth: RequestAuth, deps: { session(): string | undefined; live(id: string): boolean }) {
  if (auth.kind !== "session" || auth.via !== "cookie" || !auth.scopes.includes("admin")) return false;
  const s = auth.session;
  return s.id === deps.session() && !s.cookieOnly && !s.teamRole && !s.token && !s.owner && !s.membershipAuthority && !s.moveIn && !s.userId && !s.email && deps.live(s.id);
}
