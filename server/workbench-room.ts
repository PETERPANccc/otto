import type { IncomingMessage } from "node:http";
import { resolveMentions } from "../shared/room-mentions.ts";
import type { ResolvedSender } from "../shared/wire.ts";
import { commandReceipt } from "./commands.ts";
import { redactSecretsInText } from "./redact.ts";
import type { RequestAuth } from "./request-auth.ts";
import { addressesEveryone, isStopCommand, stopWordPlacement } from "./room-holds.ts";
import { acceptedSendMatch } from "./send-idempotency.ts";
import type { GroupRecord, Message, Store } from "./store.ts";
import { hasControlCharacters, inboxText, type WorkbenchInboxItem } from "./workbench-inbox.ts";
import type { startWorkbenchListener } from "./workbench-listener.ts";
import { enrolledWorkbenchOwner, localWorkbenchPage } from "./workbench-owner.ts";

type InboxHost = Pick<Awaited<ReturnType<typeof startWorkbenchListener>>, "isPaired" | "canEnqueue" | "enqueue" | "deliveryState" | "revalidate">;
type Host = {
  store: Pick<Store, "bot" | "group" | "groupTaskByThread" | "appendMessage" | "activePath" | "messagesFor" | "onChange">;
  port: number; session(): string | undefined; live(id: string): boolean; host(): InboxHost | undefined;
  blocked(memberId: string, groupId: string, threadId: string): boolean;
  directTarget?(memberId: string, threadId: string): boolean;
  coordinator?(send: Send): boolean;
  desktopOwner?(req: IncomingMessage): boolean;
};
type Send = {
  req: IncomingMessage; auth: RequestAuth; group: GroupRecord; threadId: string; text: string; sendId?: string;
  mentions?: string[]; body: object; sender?: ResolvedSender; queuedOrCancelled(): boolean;
};
const sourceKind = "workbench.mention", answerKind = "workbench.reply";
const sourceKey = (session: string, groupId: string, threadId: string, memberId: string, sendId: string) => JSON.stringify([session, groupId, threadId, memberId, sendId]);
const supported = new Set(["text", "threadId", "mentions", "sendId", "mode"]);
const plain = (text: string) => inboxText(text) && !hasControlCharacters(text, true) && !/<attached-|\/api\/attachments\/|omb_(?:listener|sess)_|wbpair_/iu.test(text) && redactSecretsInText(text) === text;
function refuse(status: number, message: string): never { throw Object.assign(new Error(message), { status }); }

export function createWorkbenchRoom(deps: Host) {
  const { store } = deps;
  function intended(group: GroupRecord, text: string, picks?: readonly string[]) {
    if (!text.startsWith("@") || text.indexOf("@", 1) !== -1 || addressesEveryone(text)) return;
    const members = group.memberIds.flatMap(id => store.bot(id) ?? []);
    const { bots, ambiguous } = resolveMentions(text, members, picks);
    const target = bots[0];
    if (!target || ambiguous.length || bots.length !== 1 || (picks?.length && (picks.length !== 1 || picks[0] !== target.id))) return;
    const rest = text.slice(1 + target.name.length);
    if (!rest.trim() || /^[.+-][\p{L}\p{M}\p{N}_]/u.test(rest)) return;
    return target;
  }
  function targetAt(groupId: string, threadId: string, memberId: string, text: string) {
    if (groupId === `direct:${memberId}`) return deps.directTarget?.(memberId, threadId) ? store.bot(memberId) : undefined;
    const group = store.group(groupId), task = store.groupTaskByThread(groupId, threadId);
    if (!group || group.dm || !task || task.archivedAt !== undefined || task.closedAt !== undefined || group.holds?.[memberId] || deps.blocked(memberId, groupId, threadId)) return;
    const member = intended(group, text, [memberId]);
    if (member?.id === memberId && !member.home && !member.hidden) return member;
  }
  function canDeliver(item: WorkbenchInboxItem) {
    const { groupId, threadId, messageId, memberId, text } = item, owner = deps.session();
    if (!owner || !deps.live(owner) || !plain(text) || !targetAt(groupId, threadId, memberId, text)) return false;
    const source = store.activePath(threadId).find(m => m.id === messageId);
    if (!source || !source.sendId || source.text !== text || source.role !== "user" || source.kind !== "text" || source.via || source.automated || source.channelMode !== "chat") return false;
    return commandReceipt<Message>(sourceKind, sourceKey(owner, groupId, threadId, memberId, source.sendId))?.result.id === messageId;
  }
  return {
    canDeliver,
    allowsCoordinator: (send: Send) => deps.coordinator?.(send) === true,
    postReply(item: WorkbenchInboxItem, text: string) {
      if (!plain(text) || !canDeliver(item)) return false;
      const { groupId, threadId, messageId, memberId } = item, bot = store.bot(memberId)!;
      const key = JSON.stringify([groupId, threadId, messageId, memberId]);
      const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text, replyToId: messageId, from: { botId: memberId, name: bot.name, color: bot.color } }, { kind: answerKind, key });
      return reply.text === text && reply.from?.botId === memberId && reply.replyToId === messageId;
    },
    watch: () => store.onChange(change => { if (change.type !== "sections" && change.type !== "bots.order" && change.type !== "groups.order") deps.host()?.revalidate(); }),
    postDirect(send: Omit<Send,'group'|'queuedOrCancelled'> & {memberId: string}) {
      const {memberId, threadId, req, auth, body, sendId, text, sender} = send, inbox = deps.host();
      if ((!localWorkbenchPage(req,deps.port) && deps.desktopOwner?.(req) !== true) || !enrolledWorkbenchOwner(auth,deps)) refuse(403,'仅限本机工作台私聊。');
      if (!sendId || Reflect.get(body,'threadId') !== threadId || Object.keys(body).some(k => !['text','sendId','threadId','mode'].includes(k)) || Reflect.get(body,'mode') === 'goal' || !plain(text)) refuse(400,'WorkBuddy 私聊仅支持普通文本。');
      const groupId = `direct:${memberId}`;
      if (!targetAt(groupId,threadId,memberId,text)) refuse(409,'此会话不可接收私聊。');
      if (!inbox?.isPaired(memberId)) refuse(409,'WorkBuddy 接收组件未连接。');
      return accept(inbox!,deps.session()!,groupId,threadId,memberId,text,sendId,sender);
    },
    post(send: Send) {
      const { group, threadId, text, mentions, req, auth, body, sendId } = send, inbox = deps.host();
      if (!inbox) return;
      if (deps.coordinator?.(send) === true) return;
      const paired = inbox.isPaired;
      if (!group.memberIds.some(paired)) return;
      if (!localWorkbenchPage(req, deps.port) || !enrolledWorkbenchOwner(auth, deps)) refuse(403, "Only the enrolled local workbench window may send to this fixture listener.");
      const owner = deps.session()!;
      if (Reflect.get(body, "mode") === "goal" || Object.keys(body).some(key => !supported.has(key)) || !sendId || Reflect.get(body, "threadId") !== threadId || !plain(text)) refuse(400, "This listener accepts a plain chat message in one explicit room thread, without attachments or quotes.");
      const target = intended(group, text, mentions);
      if (!target || !paired(target.id)) refuse(409, "This test room has a paired listener. Start with a single @mention of the paired member, followed by your message; no other engine was started.");
      const memberId = target.id;
      if (!targetAt(group.id, threadId, memberId, text) || isStopCommand(text, target.name) || stopWordPlacement(text) !== null) refuse(409, "This listener cannot accept this message while the member or thread is unavailable, or for a stop instruction.");
      if (send.queuedOrCancelled()) refuse(409, "This send already belongs to a queued or cancelled room turn.");
      return accept(inbox,owner,group.id,threadId,memberId,text,sendId,send.sender);
    },
  };
  function accept(inbox: InboxHost, owner: string, groupId: string, threadId: string, memberId: string, text: string, sendId: string, sender?: ResolvedSender) {
      const previous = acceptedSendMatch(store.messagesFor(threadId), sendId, text, undefined, "chat");
      const key = sourceKey(owner, groupId, threadId, memberId, sendId);
      if (previous.kind === "conflict") refuse(409, "sendId already belongs to another message");
      const existing = previous.kind === "match" ? previous.message : undefined;
      if (existing && commandReceipt<Message>(sourceKind, key)?.result.id !== existing.id) refuse(409, "sendId belongs to a different recipient or room operation");
      if (!existing && !inbox.canEnqueue(memberId)) refuse(409, "The listener inbox is full or unavailable; nothing was sent.");
      const message = existing ?? store.appendMessage(threadId, { role: "user", kind: "text", text, sendId, channelMode: "chat", sender }, { kind: sourceKind, key });
      const item = { memberId, groupId, threadId, messageId: message.id, text };
      if (!existing && !inbox.enqueue(item)) refuse(409, "Your line was saved, but not delivered; no engine was started.");
      const listenerState = inbox.deliveryState(item);
      if (listenerState === "unavailable") refuse(409, "Your original line exists, but this listener delivery is no longer available. It was not resent.");
      return { ok: true as const, threadId, message, listenerState };
  }
}
export type WorkbenchRoom = ReturnType<typeof createWorkbenchRoom>;
