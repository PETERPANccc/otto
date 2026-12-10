import { enrolledWorkbenchOwner, localWorkbenchPage } from "../workbench-owner.ts";
import type { startWorkbenchListener } from "../workbench-listener.ts";
import { PASS, type RouteHandler } from "./pass.ts";

type Dependencies = { port: number; session(): string | undefined; live(id: string): boolean; memberExists(id: string): boolean };
const base = "/api/workbench-listener/";
const refused = { error: "This action requires the enrolled local desktop workbench." };

type Control = Pick<Awaited<ReturnType<typeof startWorkbenchListener>>, "platform" | "issue" | "status" | "revoke">;
export function createWorkbenchListenerRoute(target: Control | { forMember(id: string): Control | undefined }, deps: Dependencies): RouteHandler {
  return async ({ req, res, auth, path, method, url, json, readBody }) => {
    if (!path.startsWith(base)) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const authorized = () => !res.destroyed && localWorkbenchPage(req, deps.port) && enrolledWorkbenchOwner(auth, deps);
    if (auth.kind !== "session" || !authorized()) return json(res, 403, refused);
    const route = path.slice(base.length);
    if (!["pairing", "status", "revoke"].includes(route)) return json(res, 404, { error: "Unknown listener operation." });
    if (method !== "POST") return json(res, 405, { error: "Unsupported method." });
    if (url.search || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return json(res, 400, { error: "Expected a JSON body and no query." });
    const body = await readBody(req, 1024);
    const memberId = body?.memberId;
    const listener = "forMember" in target ? (typeof memberId === "string" && target.forMember(memberId)) : target;
    if (!listener || !body || typeof body !== "object" || Object.keys(body).length !== 3 || body.userAction !== true || body.platform !== listener.platform || typeof memberId !== "string" || !/^[\w-]{1,128}$/.test(memberId)) {
      return json(res, 400, { error: `Select an exact member ID and the ${"platform" in target ? target.platform : "bound"} listener platform.` });
    }
    if (!authorized()) return json(res, 403, refused);
    if (!deps.memberExists(memberId)) return json(res, 404, { error: "Member not found." });
    if (route === "pairing") {
      const issued = listener.issue(auth.session.id, memberId);
      return issued ? json(res, 200, issued) : json(res, 409, { error: "Listener pairing unavailable." });
    }
    if (route === "revoke") listener.revoke(memberId);
    json(res, 200, listener.status(memberId));
  };
}
