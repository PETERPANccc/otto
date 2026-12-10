import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import type { Store } from "./store.ts";

/** The original app's own mark, kept as an attachment: the member list serves avatars from there, not from data URLs. */
function memberAvatar(data: string, name = "workbuddy"): string | undefined {
  const root = process.env.OMB_RESOURCES_PATH || join(dirname(process.execPath), "resources");
  if (!root) return undefined;
  const source = join(root, "member-avatars", `${name}.png`);
  try {
    if (!existsSync(source)) return undefined;
    const dir = join(data, "attachments");
    mkdirSync(dir, { recursive: true });
    const name = `${randomUUID()}.png`;
    writeFileSync(join(dir, name), readFileSync(source));
    return `/api/attachments/${name}`;
  } catch { return undefined; }
}

export function memberAvatarFor(data: string, name: string) { return memberAvatar(data, name); }

export function nativeMembers(data: string, store: Store) {
  const path = join(data, "workbench-native-members.json"), members = new Set<string>();
  let selected: string | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw Error("Native member store unavailable");
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value?.version !== 1 || Object.keys(value).length !== 2 || typeof value.workbuddy !== "string" || !/^[\w-]{8,128}$/.test(value.workbuddy)) throw Error("Native member store unavailable");
    selected = value.workbuddy; members.add(selected!);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return {
    members,
    reserved: () => selected,
    selected: () => selected && store.bot(selected) ? selected : undefined,
    invitation() {
      if (!selected || (!store.bot(selected) && members.has(selected))) selected = randomUUID();
      return { id: selected, name: 'WorkBuddy' };
    },
    accepts(id: string) { return id === selected && (!members.has(id) || !!store.bot(id)); },
    confirm(id: string) {
      if (id !== selected) throw Error('Invitation changed');
      if (store.bot(id)) return store.bot(id)!;
      const avatarUrl = memberAvatar(data);
      writeFileAtomic(path, JSON.stringify({ version: 1, workbuddy: id }), { mode: 0o600 });
      selected = id; members.add(id);
      return store.createBot({ name: "WorkBuddy", title: "原版 WorkBuddy", description: "由本机接收组件处理群任务，不由工作台模型代答。" }, {
        id, seedMessages: false,
        settle: bot => {
          bot.modelSelection = { instanceId: "workbench-native", model: "workbuddy" };
          if (avatarUrl) { bot.avatarUrl = avatarUrl; bot.avatarCrop = "mascot"; }
        },
      });
    },
  };
}
