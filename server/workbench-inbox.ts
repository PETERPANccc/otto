import { randomBytes } from "node:crypto";

export type WorkbenchInboxItem = Readonly<{ memberId: string; groupId: string; threadId: string; messageId: string; text: string }>;
export type WorkbenchProblem = 'confirmed-not-started' | 'not-ready' | 'runtime-not-found' | 'unknown';
export type InboxCallbacks = { canDeliver(item: WorkbenchInboxItem): boolean; postReply(item: WorkbenchInboxItem, text: string): boolean; delivered?(item: WorkbenchInboxItem): void; disconnected?(item: WorkbenchInboxItem): void; deferUnstarted?(item: WorkbenchInboxItem): boolean; failed?(item: WorkbenchInboxItem, problem: WorkbenchProblem): void };
export function failureBody(body: unknown): body is { deliveryId: string; problem: WorkbenchProblem } {
  return !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 2 && 'deliveryId' in body && typeof body.deliveryId === 'string' && deliveryPattern.test(body.deliveryId) && 'problem' in body && ['confirmed-not-started', 'not-ready', 'runtime-not-found', 'unknown'].some(problem => problem === body.problem);
}
const retentionMs = 15 * 60_000, capacity = 32, pollMs = 15_000;
const deliveryPattern = /^wbd_[A-Za-z0-9_-]{22}$/;
export function hasControlCharacters(text: string, allowLineWhitespace = false) {
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (code === 127 || (code < 32 && !(allowLineWhitespace && [9, 10, 13].includes(code)))) return true;
  }
  return false;
}
const isId = (v: unknown): v is string => typeof v === "string" && !!v.trim() && Buffer.byteLength(v) <= 256 && !hasControlCharacters(v);
export const inboxText = (v: unknown): v is string => typeof v === "string" && !!v.trim() && Buffer.byteLength(v) <= 8192;

export function replyBody(body: unknown): body is { deliveryId: string; text: string } {
  return !!body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 2 && "deliveryId" in body && typeof body.deliveryId === "string" && deliveryPattern.test(body.deliveryId) && "text" in body && inboxText(body.text);
}

type Delivered = { deliveryId: string; text: string };
type Answer = (status: number, message?: Delivered) => void;
type Entry = { item: WorkbenchInboxItem; id: string; expires: number; lease?: object; reply?: string; refused?: boolean; posting?: boolean };
type Waiter = { socket: object; active: () => boolean; answer: Answer; timer: NodeJS.Timeout };

/** One ephemeral inbox per token generation. Reissuing/revoking the pairing destroys all queued items and receipts. */
export class WorkbenchInbox {
  private readonly entries = new Map<string, Entry>();
  private waiter?: Waiter;
  private expiry?: NodeJS.Timeout;
  private closed = false;
  private readonly memberId: string;
  private readonly callbacks: InboxCallbacks;
  private readonly now: () => number;
  constructor(memberId: string, callbacks: InboxCallbacks, now: () => number) {
    this.memberId = memberId;
    this.callbacks = callbacks;
    this.now = now;
  }

  private allowed(item: WorkbenchInboxItem) {
    try { return !this.closed && this.callbacks.canDeliver(item) === true && !this.closed; }
    catch { return false; }
  }
  private prune() {
    const now = this.now();
    for (const [key, entry] of this.entries) if (entry.expires <= now) { this.entries.delete(key); this.abandon(entry); }
  }
  private abandon(entry: Entry) {
    if (entry.refused || entry.reply !== undefined) return;
    entry.refused = true;
    try { this.callbacks.failed?.(entry.item,'unknown'); } catch {}
  }
  private scheduleExpiry() {
    if (this.expiry || this.closed) return;
    const first = this.entries.values().next().value;
    if (first) this.expiry = setTimeout(() => { delete this.expiry; this.prune(); this.scheduleExpiry(); }, Math.max(1, first.expires - this.now())).unref();
  }
  canEnqueue() { this.prune(); return !this.closed && this.entries.size < capacity; }
  revalidate() {
    this.prune();
    for (const entry of this.entries.values()) if (!entry.refused && !this.allowed(entry.item)) { entry.refused = true; delete entry.lease; }
  }
  deliveryState(item: WorkbenchInboxItem): "pending" | "replied" | "unavailable" {
    this.prune();
    const entry = this.entries.get(JSON.stringify([item.groupId, item.threadId, item.messageId]));
    if (this.closed || !entry || item.memberId !== this.memberId || item.text !== entry.item.text || entry.refused) return "unavailable";
    if (!this.allowed(entry.item)) { entry.refused = true; delete entry.lease; return "unavailable"; }
    return entry.reply === undefined ? "pending" : "replied";
  }
  enqueue(input: WorkbenchInboxItem) {
    if (!input || input.memberId !== this.memberId || ![input.memberId, input.groupId, input.threadId, input.messageId].every(isId) || !inboxText(input.text)) return false;
    const { memberId, groupId, threadId, messageId, text } = input;
    const item = Object.freeze({ memberId, groupId, threadId, messageId, text });
    if (!this.allowed(item)) return false;
    this.prune();
    const key = JSON.stringify([groupId, threadId, messageId]), existing = this.entries.get(key);
    if (existing) return !existing.refused && existing.item.text === text;
    if (this.entries.size >= capacity) return false;
    this.entries.set(key, { item, id: `wbd_${randomBytes(16).toString("base64url")}`, expires: this.now() + retentionMs });
    this.scheduleExpiry();
    this.wake();
    return true;
  }
  private finish(waiter: Waiter, status: number, delivery?: Delivered) {
    if (this.waiter !== waiter) return;
    delete this.waiter;
    clearTimeout(waiter.timer);
    waiter.answer(status, delivery);
  }
  private wake(timeout = false) {
    const w = this.waiter;
    if (!w) return;
    if (this.closed || !w.active()) return this.finish(w, 409);
    this.prune();
    for (const entry of this.entries.values()) {
      if (entry.refused || entry.reply !== undefined) continue;
      if (!this.allowed(entry.item)) { entry.refused = true; delete entry.lease; continue; }
      if (this.waiter !== w || !w.active() || this.closed) return this.finish(w, 409);
      if (entry.lease || entry.posting) return this.finish(w, 409);
      entry.lease = w.socket;
      try { this.callbacks.delivered?.(entry.item); }
      catch { entry.refused = true; delete entry.lease; return this.finish(w, 409); }
      if (!this.allowed(entry.item)) { entry.refused = true; delete entry.lease; return this.finish(w, 409); }
      return this.finish(w, 200, { deliveryId: entry.id, text: entry.item.text });
    }
    if (timeout) this.finish(w, 204);
  }
  poll(socket: object, active: () => boolean, answer: Answer) {
    if (this.closed || this.waiter || !active()) { answer(409); return () => {}; }
    const w: Waiter = { socket, active, answer, timer: setTimeout(() => this.wake(true), pollMs).unref() };
    this.waiter = w;
    this.wake();
    return () => { if (this.waiter === w) { clearTimeout(w.timer); delete this.waiter; } };
  }
  reply(socket: object, id: string, text: string) {
    if (!deliveryPattern.test(id) || !inboxText(text)) return 400;
    this.prune();
    const entry = Array.from(this.entries.values()).find(e => e.id === id);
    if (this.closed || !entry || entry.refused) return 404;
    if (!this.allowed(entry.item)) { entry.refused = true; delete entry.lease; return 404; }
    if (entry.reply !== undefined) return entry.reply === text ? 204 : 409;
    if (entry.lease !== socket || entry.posting) return 409;
    // A callback may have appended and then thrown. Never invoke it twice on an ambiguous outcome.
    entry.posting = true;
    let posted = false;
    try { posted = this.callbacks.postReply(entry.item, text) === true; }
    catch { posted = false; }
    delete entry.lease;
    delete entry.posting;
    if (!posted || entry.refused || this.closed) { entry.refused = true; return 409; }
    entry.reply = text;
    return 204;
  }
  fail(socket: object, id: string, problem: WorkbenchProblem) {
    this.prune();
    const entry = Array.from(this.entries.values()).find(e => e.id === id);
    if (this.closed || !entry || !this.callbacks.failed || !this.allowed(entry.item) || entry.refused) return 404;
    if (entry.lease !== socket || entry.posting || entry.reply !== undefined) return 409;
    entry.refused = true;
    delete entry.lease;
    if (problem === 'confirmed-not-started' && this.callbacks.deferUnstarted?.(entry.item)) {
      this.entries.delete(JSON.stringify([entry.item.groupId, entry.item.threadId, entry.item.messageId]));
      return 204;
    }
    this.callbacks.failed(entry.item, problem === 'confirmed-not-started' ? 'not-ready' : problem);
    return 204;
  }
  disconnect(socket: object) {
    const w = this.waiter;
    if (w?.socket === socket) this.finish(w, 409);
    for (const entry of this.entries.values()) if (entry.lease === socket) {
      delete entry.lease;
      try { this.callbacks.disconnected?.(entry.item); } catch { entry.refused = true; }
    }
  }
  close() {
    this.closed = true;
    clearTimeout(this.expiry);
    const pending = [...this.entries.values()];
    this.entries.clear();
    for (const entry of pending) this.abandon(entry);
    if (this.waiter) this.finish(this.waiter, 409);
  }
}
