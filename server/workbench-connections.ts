import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { workbenchPlatforms, type WorkbenchConnection, type WorkbenchWindowSelection } from "../shared/workbench-connections.ts";
import { writeFileAtomic } from "./atomic.ts";
import { createWindowHost, windowUuid } from "./workbench-window-host.ts";

type Seat = Pick<WorkbenchConnection, "memberId" | "platform" | "name">;
type Candidate = { key: string; platform: string; memberId?: string; expiresAt: number };
export class WindowLinkError extends Error {
  status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}
const refuse = (status: number, code: string): never => { throw new WindowLinkError(status, code); };
const platforms = new Set<string>(workbenchPlatforms);
export const knownPlatform = (p: unknown): p is string => typeof p === "string" && platforms.has(p);
export const memberName = (n: unknown): n is string => typeof n === "string" && !!n.trim() && n.trim() === n && [...n].length <= 64 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(n);
const caption = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 240);

function load(file: string): Seat[] {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 96_000) return refuse(503, "seat_store_unavailable");
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.version === 1 && Array.isArray(data.seats) && data.seats.length <= 128 && data.seats.every((s: Seat) =>
      s && Object.keys(s).length === 3 && windowUuid(s.memberId) && knownPlatform(s.platform) && memberName(s.name)) && new Set(data.seats.map((s: Seat) => s.memberId)).size === data.seats.length) return data.seats;
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; }
  return refuse(503, "seat_store_unavailable");
}

export function workbenchConnections(data: string, onlyProcess?: number, makeHost = createWindowHost, now = Date.now) {
  let session: string | undefined, seats: Seat[] = [], busy = false, generation = 0;
  let expire: ReturnType<typeof setTimeout> | undefined;
  const choices = new Map<string, Candidate>(), keys = new Map<string, string>();
  const host = makeHost(key => {
    for (const [id, c] of choices) if (key === null || c.key === key) choices.delete(id);
    for (const [id, k] of keys) if (key === null || k === key) keys.delete(id);
    if (key !== null && !busy && !choices.size && !keys.size) host.close();
  }, onlyProcess);
  const path = (id: string) => join(data, `workbench-window-seats-${id}.json`);
  const save = (rows: Seat[]) => {
    try { writeFileAtomic(path(session!), JSON.stringify({ version: 1, seats: rows }), { mode: 0o600 }); }
    catch { return refuse(503, "seat_store_unavailable"); }
    seats = rows;
  };
  function stop() {
    generation++; clearTimeout(expire); choices.clear(); keys.clear(); seats = []; session = undefined; host.close();
  }
  function use(id: string) {
    if (!windowUuid(id)) refuse(403, "local_owner_required");
    if (session !== id) { stop(); seats = load(path(id)); session = id; }
  }
  const publicSeat = (seat: Seat): WorkbenchConnection => ({ ...seat, kind: "local-window", status: keys.has(seat.memberId) ? "linked" : "unavailable" });
  const find = (id: string, platform: string) => seats.find(s => s.memberId === id && s.platform === platform) ?? refuse(404, "seat_not_found");
  async function exclusive<T>(active: () => boolean, run: (guard: () => void) => Promise<T>) {
    if (busy) refuse(409, "selection_busy");
    busy = true;
    const epoch = generation;
    const guard = () => { if (epoch !== generation || !active()) refuse(403, "local_owner_required"); };
    try { guard(); const result = await run(guard); guard(); return result; }
    finally { busy = false; if (!choices.size && !keys.size) host.close(); }
  }
  return {
    close: stop,
    sessionRevoked(id: string) {
      if (!windowUuid(id)) return;
      if (id === session) stop();
      try { unlinkSync(path(id)); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not remove revoked local window seats.");
      }
    },
    list(id: string) { use(id); return { connections: seats.map(publicSeat) }; },
    async windows(id: string, platform: string, memberId: string | undefined, active: () => boolean): Promise<WorkbenchWindowSelection> {
      use(id);
      return exclusive(active, async guard => {
        if (memberId) find(memberId, platform);
        choices.clear(); clearTimeout(expire);
        const result = await host.scan(); guard();
        if (memberId) find(memberId, platform);
        const expiresAt = now() + 90_000;
        const rows = result.flatMap(row => {
          const choiceId = randomUUID(), title = caption(row.title), app = caption(row.app);
          if (!title || !app) return [];
          choices.set(choiceId, { key: row.key, platform, memberId, expiresAt });
          return [{ choiceId, title, app }];
        });
        expire = setTimeout(() => { choices.clear(); if (!busy && !keys.size) host.close(); }, 90_000).unref();
        return { choices: rows, expiresAt };
      });
    },
    async link(id: string, platform: string, memberId: string | undefined, name: string, choiceId: string, active: () => boolean) {
      use(id);
      return exclusive(active, async guard => {
        const old = memberId ? find(memberId, platform) : undefined;
        if (!old && seats.length >= 128) refuse(409, "seat_limit");
        const c = choices.get(choiceId);
        if (!c || c.expiresAt <= now() || platform !== c.platform || memberId !== c.memberId) return refuse(409, "selection_expired");
        if ([...keys].some(([seatId, k]) => k === c.key && seatId !== memberId)) return refuse(409, "window_already_linked");
        if (await host.check(c.key) !== "ok") return refuse(409, "window_gone");
        guard();
        if (choices.get(choiceId) !== c || c.expiresAt <= now()) refuse(409, "selection_expired");
        if (old) find(old.memberId, platform);
        const seat: Seat = { memberId: old?.memberId ?? randomUUID(), platform, name };
        save(old ? seats.map(s => s === old ? seat : s) : [...seats, seat]);
        choices.clear(); clearTimeout(expire); keys.set(seat.memberId, c.key);
        return { connection: publicSeat(seat) };
      });
    },
    async focus(id: string, platform: string, memberId: string, active: () => boolean) {
      use(id);
      return exclusive(active, async guard => {
        find(memberId, platform);
        const key = keys.get(memberId);
        if (!key) return refuse(409, "window_gone");
        const result = await host.focus(key); guard();
        if (result === "gone" || keys.get(memberId) !== key) { keys.delete(memberId); refuse(409, "window_gone"); }
        if (result !== "ok") refuse(409, "focus_denied");
      });
    },
    revoke(id: string, platform: string, memberId: string) {
      use(id); find(memberId, platform);
      save(seats.filter(s => s.memberId !== memberId)); keys.delete(memberId);
      for (const [choiceId, c] of choices) if (c.memberId === memberId) choices.delete(choiceId);
      if (!busy && !choices.size && !keys.size) host.close();
    },
  };
}
