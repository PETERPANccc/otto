import { enrolledWorkbenchOwner, localWorkbenchPage } from "../workbench-owner.ts";
import { knownPlatform, memberName, WindowLinkError, type workbenchConnections } from "../workbench-connections.ts";
import { windowUuid } from "../workbench-window-host.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const base = "/api/workbench-connections";
type Owner = { port: number; session(): string | undefined; live(id: string): boolean };
export function createWindowConnectionRoutes(seats: ReturnType<typeof workbenchConnections>, owner: Owner): RouteHandler {
  return async ({ req, res, path, method, url, auth, json, readBody }) => {
    if (path !== base && !path.startsWith(base + "/")) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const active = () => !res.destroyed && localWorkbenchPage(req, owner.port) && enrolledWorkbenchOwner(auth, owner);
    const error = (n: number, code: string) => json(res, n, { error: code, code });
    if (auth.kind !== "session" || !active()) return error(403, "local_owner_required");
    const id = auth.session.id, op = path.slice(base.length);
    try {
      if (url.search) return error(400, "invalid_selection");
      if (!op) return method === "GET" ? json(res, 200, seats.list(id)) : error(405, "invalid_method");
      if (!["/windows", "/link", "/revoke", "/focus"].includes(op)) return error(404, "unknown_operation");
      if (method !== "POST") return error(405, "invalid_method");
      if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") return error(415, "expected_json");
      const body = await readBody(req, 2048);
      if (!active()) return error(403, "local_owner_required");
      const allowed = op === "/link" ? ["platform", "memberId", "userAction", "choiceId", "name"] : ["platform", "memberId", "userAction"];
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !allowed.includes(k)) || !knownPlatform(body.platform) ||
          body.userAction !== true || (body.memberId !== undefined && !windowUuid(body.memberId))) return error(400, "invalid_selection");
      const { platform, memberId } = body;
      if (op === "/windows") return json(res, 200, await seats.windows(id, platform, memberId, active));
      if (op === "/link") {
        if (!memberName(body.name) || !windowUuid(body.choiceId)) return error(400, "invalid_selection");
        return json(res, 200, await seats.link(id, platform, memberId, body.name, body.choiceId, active));
      }
      if (!memberId) return error(400, "invalid_selection");
      if (op === "/focus") await seats.focus(id, platform, memberId, active);
      else seats.revoke(id, platform, memberId);
      res.writeHead(204).end();
    } catch (e) {
      if (!active()) return error(403, "local_owner_required");
      if (e instanceof WindowLinkError) return error(e.status, e.message);
      const status = (e as { status?: unknown })?.status;
      return status === 400 || status === 413 ? error(status, "invalid_selection") : error(503, "window_host_unavailable");
    }
  };
}
