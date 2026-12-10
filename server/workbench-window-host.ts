import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type WindowCandidate = { key: string; title: string; app: string };
export type WindowOutcome = "ok" | "gone" | "denied";
export type WindowHost = {
  scan(): Promise<WindowCandidate[]>; check(key: string): Promise<"ok" | "gone">;
  focus(key: string): Promise<WindowOutcome>; close(): void;
};
export const windowUuid = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
const failing = () => Error("Window host unavailable");
const script = fileURLToPath(new URL("../integrations/window-link/window-host.ps1", import.meta.url));

export function createWindowHost(lost: (key: string | null) => void, onlyProcess?: number): WindowHost {
  let child: ChildProcessWithoutNullStreams | undefined;
  let pending: { resolve(value: unknown): void; reject(error: Error): void } | undefined;
  function close() {
    if (!child) return;
    const prev = child; child = undefined;
    prev.stdin.end(); prev.kill();
    pending?.reject(failing()); pending = undefined;
    lost(null);
  }
  function launch() {
    if (process.platform !== "win32" || !process.env.SystemRoot) throw failing();
    const exe = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const proc = spawn(exe, ["-NoProfile", "-NonInteractive", "-STA", "-File", script, String(onlyProcess ?? 0)], { windowsHide: true, stdio: "pipe" });
    child = proc;
    const ended = () => { if (child === proc) close(); };
    proc.once("exit", ended); proc.once("error", ended); proc.stdin.on("error", ended);
    proc.stderr.resume();
    let rest = "";
    proc.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (child !== proc) return;
      rest += text;
      if (rest.length > 512_000) return ended();
      for (let end; (end = rest.indexOf("\n")) !== -1;) {
        const line = rest.slice(0, end); rest = rest.slice(end + 1);
        try {
          const msg = JSON.parse(line);
          if (windowUuid(msg.lost)) { lost(msg.lost); continue; }
          const task = pending; pending = undefined;
          if (!task || !Object.hasOwn(msg, "result")) { task?.reject(failing()); return ended(); }
          task.resolve(msg.result);
        } catch { return ended(); }
      }
    });
    return proc;
  }
  async function command(op: string, start = false): Promise<unknown> {
    if (pending) throw failing();
    const proc = child ?? (start && launch());
    if (!proc) return "gone";
    const timer = setTimeout(() => { if (child === proc) close(); }, 15_000).unref();
    try {
      return await new Promise((resolve, reject) => { pending = { resolve, reject }; proc.stdin.write(op + "\n"); });
    } finally { clearTimeout(timer); }
  }
  return {
    close,
    async scan() {
      const rows = await command("scan", true);
      if (!Array.isArray(rows) || rows.length > 128 || rows.some(c => !c || !windowUuid(c.key) || typeof c.title !== "string" || typeof c.app !== "string")) { close(); throw failing(); }
      return rows as WindowCandidate[];
    },
    async check(key) { return windowUuid(key) && await command("check " + key) === "ok" ? "ok" : "gone"; },
    async focus(key) {
      const result = windowUuid(key) && await command("focus " + key);
      return result === "ok" || result === "denied" ? result : "gone";
    },
  };
}
