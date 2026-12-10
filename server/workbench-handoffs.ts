import type { IncomingMessage } from "node:http";
import type { HandoffView, HostTurnResult } from "./coordinator.ts";
import { commandReceipt, runCommand } from "./commands.ts";
import { unfinishedHandoffReceipts } from "./message-db.ts";
import type { RequestAuth } from "./request-auth.ts";
import { enrolledWorkbenchOwner, localWorkbenchPage } from "./workbench-owner.ts";
import type { Store, Message, GroupRecord } from "./store.ts";
import type { WorkbenchInboxItem } from "./workbench-inbox.ts";
import type { startWorkbenchListener } from "./workbench-listener.ts";
import { resolveMentions } from "../shared/room-mentions.ts";
import { redactSecretsInText } from "./redact.ts";
import { hasControlCharacters, inboxText } from "./workbench-inbox.ts";

type Host = Pick<Awaited<ReturnType<typeof startWorkbenchListener>>, "isPaired" | "canEnqueue" | "enqueue">;
type Root = { rootId: string; groupId: string; threadId: string; messageId: string; chiefId: string; ownerId: string };
type Delivery = { nodeId: string; root: Root; item: WorkbenchInboxItem };
type Send = { req: IncomingMessage; auth: RequestAuth; group: GroupRecord; threadId: string; text: string; sendId?: string; mentions?: string[]; body: object };
type Deps = {
  store: Store; port: number; session(): string | undefined; live(id: string): boolean;
  host(): Host | undefined; members: ReadonlySet<string>;
  blocked(memberId: string, groupId: string, threadId: string): boolean;
  line(threadId: string, state: "queued" | "delivered" | "replied" | "unknown" | "revoked"): string;
  timeoutMs?: number;
};
const admitted = "workbench.handoff.admitted", roots = "workbench.handoff.root", sent = "workbench.handoff.sent", answered = "workbench.handoff.reply";
const plain = (text: string) => inboxText(text) && redactSecretsInText(text) === text && !hasControlCharacters(text, true) && !/<attached-|\/api\/attachments\/|omb_(?:listener|sess)_|wbpair_|pachat_[\w.~-]+/iu.test(text);
const sourceKey = (owner: string, group: string, thread: string, sendId: string) => JSON.stringify([owner, group, thread, sendId]);
const itemKey = (item: WorkbenchInboxItem) => JSON.stringify([item.memberId, item.groupId, item.threadId, item.messageId]);

/** A transport for the existing coordinator, not another scheduler. Only a pinned desktop request may use its explicitly registered members. */
export function createWorkbenchHandoffs(deps: Deps) {
  const { store } = deps;
  const pending = new Map<string, { delivery: Delivery; promise: Promise<HostTurnResult>; settle(result: HostTurnResult): void; close(): void }>();
  let closed = false;
  function note(delivery: Delivery, state: Parameters<Deps["line"]>[1]) {
    store.appendMessage(delivery.item.threadId, { role: "bot", kind: "activity", tool: { name: deps.line(delivery.item.threadId, state), ok: state === "queued" || state === "replied" || state === "delivered" } }, { kind: `workbench.handoff.${state}`, key: delivery.nodeId });
  }
  function valid(delivery: Delivery) {
    const { root, item } = delivery, owner = deps.session(), group = store.group(item.groupId), task = store.groupTaskByThread(item.groupId, item.threadId);
    if (closed || !plain(item.text) || owner !== root.ownerId || !owner || !deps.live(owner) || !deps.members.has(item.memberId) || !group || group.dm || !task || task.archivedAt !== undefined || task.closedAt !== undefined || group.holds?.[item.memberId] || deps.blocked(item.memberId, group.id, item.threadId)) return false;
    const chief = store.bot(root.chiefId), member = store.bot(item.memberId);
    if (!group.memberIds.includes(root.chiefId) || !group.memberIds.includes(item.memberId) || !chief?.chiefOfStaff || chief.hidden || !member || member.hidden || member.home) return false;
    const source = store.activePath(root.threadId).find(message => message.id === root.messageId);
    const admission = source?.sendId && commandReceipt<{ chiefId: string; text: string }>(admitted, sourceKey(root.ownerId, root.groupId, root.threadId, source.sendId));
    if (!admission || admission.result.chiefId !== root.chiefId || admission.result.text !== source?.text) return false;
    const request = store.activePath(item.threadId).find(message => message.id === item.messageId);
    return !!source && source.role === "user" && !source.via && !source.automated && !!request && request.role === "bot" && request.from?.botId === root.chiefId && request.text === item.text && request.replyToId === root.messageId && request.roomRequest?.phase === "request";
  }
  function deliveryOf(item: WorkbenchInboxItem) {
    return commandReceipt<Delivery>("workbench.handoff.item", itemKey(item))?.result;
  }
  function end(delivery: Delivery, state: "unknown" | "revoked") {
    const current = pending.get(delivery.nodeId);
    if (current) { pending.delete(delivery.nodeId); current.close(); }
    try { note(delivery, state); } catch { console.error("Workbench handoff state receipt unavailable."); }
    current?.settle({ ok: false, text: deps.line(delivery.item.threadId, state) });
  }
  return {
    reconcileInterrupted() {
      // The coordinator need not rerun a child after a crash. Repair local status independently of pairing; never enqueue here.
      let cursor = 0;
      for (;;) {
        const batch = unfinishedHandoffReceipts(cursor);
        if (!batch.length) return;
        for (const row of batch) {
          cursor = row.cursor;
          const delivery: Delivery = JSON.parse(row.result);
          if (delivery.nodeId !== row.key || delivery.item.groupId !== delivery.root.groupId || delivery.item.threadId !== delivery.root.threadId || !store.groupTaskByThread(delivery.item.groupId, delivery.item.threadId)) continue;
          note(delivery, commandReceipt(answered, row.key) ? "replied" : "unknown");
        }
      }
    },
    admit(send: Send) {
      const owner = deps.session(), chiefId = send.group.defaultResponder.kind === "member" ? send.group.defaultResponder.botId : undefined;
      const chief = chiefId && store.bot(chiefId);
      if (!chief || !chief.chiefOfStaff || deps.members.has(chief.id) || !send.group.memberIds.some(id => deps.members.has(id))) return false;
      if (!localWorkbenchPage(send.req, deps.port) || !enrolledWorkbenchOwner(send.auth, deps) || !owner || !send.sendId || Reflect.get(send.body, "threadId") !== send.threadId || Reflect.get(send.body, "mode") === "goal") return false;
      if (Object.keys(send.body).some(key => !["text", "threadId", "mentions", "sendId", "mode"].includes(key)) || !plain(send.text)) return false;
      const mentioned = resolveMentions(send.text, send.group.memberIds.flatMap(id => store.bot(id) ?? []), send.mentions);
      if (mentioned.ambiguous.length || (mentioned.bots.length ? mentioned.bots.length !== 1 || mentioned.bots[0]!.id !== chief.id : send.text.includes("@"))) return false;
      const key = sourceKey(owner, send.group.id, send.threadId, send.sendId);
      if (store.messagesFor(send.threadId).some(message => message.sendId === send.sendId) && !commandReceipt(admitted, key)) return false;
      const entry = { chiefId: chief.id, text: send.text };
      const old = runCommand({ kind: admitted, key }, () => entry);
      return old.chiefId === entry.chiefId && old.text === entry.text;
    },
    pinRoot(rootId: string, groupId: string, threadId: string, chiefId: string, messageId: string | undefined) {
      const owner = deps.session(), source = messageId && store.activePath(threadId).find(message => message.id === messageId);
      if (!owner || !deps.live(owner) || !source || source.role !== "user" || !source.sendId || source.via || source.automated) return;
      const admission = commandReceipt<{ chiefId: string; text: string }>(admitted, sourceKey(owner, groupId, threadId, source.sendId));
      if (admission?.result.chiefId !== chiefId || admission.result.text !== source.text) return;
      runCommand({ kind: roots, key: rootId }, () => ({ rootId, groupId, threadId, chiefId, ownerId: owner, messageId: source.id } satisfies Root));
    },
    root(rootId: string) { return commandReceipt<Root>(roots, rootId)?.result; },
    owns(item: WorkbenchInboxItem) { return !!deliveryOf(item); },
    canDeliver(item: WorkbenchInboxItem) {
      const delivery = deliveryOf(item);
      return !!delivery && delivery.item.text === item.text && valid(delivery) && !commandReceipt("workbench.handoff.unknown", delivery.nodeId) && !commandReceipt("workbench.handoff.revoked", delivery.nodeId);
    },
    delivered(item: WorkbenchInboxItem) { const delivery = deliveryOf(item); if (delivery && valid(delivery)) note(delivery, "delivered"); },
    disconnected(item: WorkbenchInboxItem) { const delivery = deliveryOf(item); if (delivery) end(delivery, "unknown"); },
    postReply(item: WorkbenchInboxItem, text: string) {
      const delivery = deliveryOf(item);
      if (!delivery || delivery.item.text !== item.text || !valid(delivery) || !plain(text) || commandReceipt("workbench.handoff.unknown", delivery.nodeId) || commandReceipt("workbench.handoff.revoked", delivery.nodeId)) return false;
      const member = store.bot(item.memberId)!;
      const message = store.appendMessage(item.threadId, { role: "bot", kind: "text", text, from: { botId: member.id, name: member.name, color: member.color }, replyToId: delivery.root.messageId, roomRequest: { id: delivery.nodeId, phase: "result" } }, { kind: answered, key: delivery.nodeId });
      if (message.text !== text || message.from?.botId !== item.memberId || message.replyToId !== delivery.root.messageId) return false;
      note(delivery, "replied");
      const current = pending.get(delivery.nodeId);
      if (current) { pending.delete(delivery.nodeId); current.close(); current.settle({ ok: true, text }); }
      return true;
    },
    run(node: HandoffView, parent: HandoffView | undefined, signal: AbortSignal, requestId: string): Promise<HostTurnResult> | undefined {
      if (!deps.members.has(node.botId)) return;
      const failure = () => Promise.resolve({ ok: false, text: deps.line(node.threadId, "revoked") });
      const root = commandReceipt<Root>(roots, node.rootId)?.result;
      if (!root || !parent || parent.botId !== root.chiefId || node.groupId !== root.groupId || node.threadId !== root.threadId) return failure();
      const request = store.messagesFor(node.threadId).find(message => message.roomRequest?.id === requestId && message.roomRequest.phase === "request" && message.from?.botId === parent.botId && message.replyToId === root.messageId);
      if (!request) return failure();
      const item = { memberId: node.botId, groupId: root.groupId, threadId: node.threadId, messageId: request.id, text: request.text ?? "" };
      const delivery = { nodeId: node.id, root, item };
      if (commandReceipt("workbench.handoff.revoked", node.id)) return failure();
      if (commandReceipt("workbench.handoff.unknown", node.id)) return Promise.resolve({ ok: false, text: deps.line(node.threadId, "unknown") });
      if (!valid(delivery) || signal.aborted) return failure();
      const reply = commandReceipt<Message>(answered, node.id)?.result;
      if (reply) return Promise.resolve({ ok: true, text: reply.text ?? "" });
      const inFlight = pending.get(node.id);
      if (inFlight) { if (!deps.host()?.isPaired(node.botId)) end(delivery, "revoked"); return inFlight.promise; }
      if (commandReceipt(sent, node.id)) { end(delivery, "unknown"); return Promise.resolve({ ok: false, text: deps.line(node.threadId, "unknown") }); }
      if (!deps.host()?.isPaired(node.botId) || !deps.host()?.canEnqueue(node.botId)) return failure();
      runCommand({ kind: sent, key: node.id }, () => delivery);
      runCommand({ kind: "workbench.handoff.item", key: itemKey(item) }, () => delivery);
      note(delivery, "queued");
      let settle!: (result: HostTurnResult) => void;
      const promise = new Promise<HostTurnResult>(resolve => { settle = resolve; });
      const abort = () => end(delivery, "unknown");
      const timer = setTimeout(abort, deps.timeoutMs ?? 60_000).unref();
      const close = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
      pending.set(node.id, { delivery, promise, settle, close });
      signal.addEventListener("abort", abort, { once: true });
      try { if (signal.aborted || !deps.host()?.enqueue(item)) abort(); }
      catch { abort(); }
      return promise;
    },
    revalidate() { for (const { delivery } of pending.values()) if (!valid(delivery) || !deps.host()?.isPaired(delivery.item.memberId)) end(delivery, "revoked"); },
    close() { for (const { delivery } of pending.values()) end(delivery, "unknown"); closed = true; },
  };
}
