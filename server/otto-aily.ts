import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { localWorkbenchPage, enrolledWorkbenchOwner } from './workbench-owner.ts';
import { PASS, type RouteHandler } from './routes/pass.ts';
import { startOttoPullHost } from './otto-pull-host.ts';
import { commandReceipt, runCommand } from './commands.ts';
import { memberAvatarFor } from './workbench-native-members.ts';
import { mailboxOrigin, handoffText } from './aily-mailbox-card.ts';
import type { Store, Message } from './store.ts';
import type { WorkbenchInboxItem } from './workbench-inbox.ts';

type Deps = { data: string; store: Store; port: number; session(): string | undefined; live(id: string): boolean; blocked(member: string, group: string, thread: string): boolean };
type FixedMailbox = {state():{mailboxReady:boolean;paired:boolean;reachable:boolean};enable():Promise<unknown>;invite():Promise<unknown>;close():void};
export type OpenFixedMailbox = (data:string,host:Awaited<ReturnType<typeof startOttoPullHost>>,member:string)=>FixedMailbox|null|Promise<FixedMailbox|null>;
const openPackagedFixed: OpenFixedMailbox = async (data,host,member) => {
  const module = await import(new URL('../aily-test/packaged-fixed-200.mjs', import.meta.url).href);
  return module.open(data,host,member);
};
type Member = { version: 1; member: string };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

/** One Aily member per OTTO workspace. Membership and its own token are minted at start-up, so no desktop click is needed. */
export async function startOttoAily(deps: Deps, room: () => { canDeliver(i: WorkbenchInboxItem): boolean; postReply(i: WorkbenchInboxItem, text: string): boolean }, unfinished: (member: string) => WorkbenchInboxItem[], openFixed = process.versions.electron && import.meta.url.endsWith('.js') ? openPackagedFixed : undefined) {
  const path = join(deps.data, 'otto-aily-member.json');
  let saved: Member | undefined;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 1024) throw Error('Aily member unavailable');
    const v = JSON.parse(readFileSync(path, 'utf8'));
    if (!v || v.version !== 1 || Object.keys(v).length !== 2 || typeof v.member !== 'string' || !/^[\w-]{8,128}$/.test(v.member)) throw Error('Aily member unavailable');
    saved = v;
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const member = () => {
    if (saved) return saved.member;
    const id = randomUUID();
    writeFileAtomic(path, JSON.stringify({ version: 1, member: id }), { mode: 0o600 });
    saved = { version: 1, member: id };
    return id;
  };
  const ensureBot = (id: string, label?: string) => {
    const existing = deps.store.bot(id);
    if (existing) { if (label && existing.name !== label) deps.store.patchBot?.(id, { name: label }); return; }
    const avatar = memberAvatarFor(deps.data, 'aily');
    deps.store.createBot({ name: label || 'Aily', title: 'Aily 原版', description: '由你自己的 Aily 侧定时查收；OTTO 只交任务并收回原消息。' }, {
      id, seedMessages: false,
      settle: bot => { bot.modelSelection = { instanceId: 'otto-aily', model: 'original-profile' }; if (avatar) { bot.avatarUrl = avatar; bot.avatarCrop = 'circle'; } },
    });
  };

  const id = member();
  const savedBot = deps.store.bot(id);
  if (savedBot && savedBot.modelSelection.instanceId === 'otto-aily' && (!savedBot.avatarUrl || savedBot.avatarCrop !== 'circle')) {
    const face = memberAvatarFor(deps.data, 'aily');
    if (face) deps.store.patchBot(id, { avatarUrl: face, avatarCrop: 'circle' });
  }
  const grantPath = join(deps.data, 'otto-aily-grant.json');
  const clientPath = join(deps.data, 'otto-aily-client.json');
  if (!existsSync(grantPath)) {
    ensureBot(id);
    const token = 'otto_' + randomBytes(32).toString('base64url');
    writeFileAtomic(grantPath, JSON.stringify({ version: 1, owner: 'local-relay', member: id, generation: 'aily:' + id, digest: digest(token) }), { mode: 0o600 });
    writeFileAtomic(clientPath, JSON.stringify({ version: 1, channel: 'aily', member: id, token, createdAt: Date.now() }), { mode: 0o600 });
  }

  const show = (i: WorkbenchInboxItem, text: string) => {
    const key = JSON.stringify([i.groupId, i.threadId, i.messageId, i.memberId]), prior = commandReceipt<Message>('otto.aily.status', key), tool = { name: 'notice: ' + text, ok: true };
    if (prior) deps.store.patchMessage(i.threadId, prior.result.id, { tool });
    else {
      const bot = deps.store.bot(i.memberId);
      deps.store.appendMessage(i.threadId, { role: 'bot', kind: 'activity', tool, ...(bot ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}) }, { kind: 'otto.aily.status', key });
    }
  };
  const host = await startOttoPullHost({
    channel: 'aily', ownerStrict: false, data: deps.data, local: process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local'), live: deps.live,
    generation: botId => deps.store.bot(botId) ? `aily:${botId}` : undefined,
    activate(botId, label) { ensureBot(botId, label); },
    canSwitch: botId => !deps.store.bot(botId) || unfinished(botId).length === 0,
    switched() {},
    canDeliver: i => host.enabled(i.memberId) && room().canDeliver(i),
    postReply: (i, text) => room().postReply(i, text),
    status: (i, state) => {
      if (state === 'waiting') { runCommand({ kind: 'workbench.native.sent', key: JSON.stringify([i.groupId, i.threadId, i.messageId, i.memberId]) }, () => i); show(i, '已进入 OTTO 待办，等待 Aily 查收。'); }
      if (state === 'claimed') show(i, 'Aily 已取件，等待真实回复。');
      if (state === 'replied') show(i, 'Aily 已回到本条原消息。');
      if (state === 'closed') show(i, 'OTTO 本条已过期或接单条件已变；未重派。');
      if (state === 'unknown') show(i, 'OTTO 未确认本次结果；未重派。');
    },
  });
  let fixed: FixedMailbox | null = null;
  if (openFixed) {
    try { fixed = await openFixed(deps.data,host,id); } catch { console.warn('Aily fixed mailbox could not be loaded'); }
    if (fixed) void fixed.enable().catch(() => {});
  }
  const route: RouteHandler = async ({ req, res, path: path5, method, url, auth, json, readBody }) => {
    const base = '/api/otto-aily';
    if (path5 !== base && !path5.startsWith(base + '/')) return PASS;
    res.setHeader('cache-control', 'private, no-store');
    const allowed = () => localWorkbenchPage(req, deps.port) && enrolledWorkbenchOwner(auth, deps);
    if (auth.kind !== 'session' || !allowed()) return json(res, 403, { error: '请使用本机 OTTO 工作台。' });
    if (url.search) return json(res, 400, { error: 'Unexpected query' });
    if (path5 === base && method === 'GET') return json(res, 200, { platform: 'aily', configured: host.enabled(), mailboxReady: openFixed ? !!fixed?.state().reachable : !!(await mailboxOrigin()), ...(openFixed ? {paired: !!fixed?.state().paired, fixed: true} : {}), member: { id, name: deps.store.bot(id)?.name ?? 'Aily' }, clientPath, descriptor: host.descriptor });
    if (method !== 'POST') return json(res, 405, { error: 'Unsupported method' });
    if (path5 === base + '/handoff' || (openFixed && path5 === base + '/enable')) {
      if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return json(res, 415, { error: 'Expected JSON' });
      const body = await readBody(req, 1024);
      if (!body || !Object.keys(body).every(k => k === 'userAction') || body.userAction !== true) return json(res, 400, { error: 'Explicit user action required' });
      if (openFixed) {
        if (!fixed) return json(res, 503, {error: '此工作区未接入固定收件箱；未更改配对。'});
        try { return json(res, 200, path5.endsWith('/enable') ? await fixed.enable() : await fixed.invite()); }
        catch { return json(res, 503, {error: '固定收件箱暂不可用，未更改配对。'}); }
      }
      const origin = await mailboxOrigin();
      if (!origin) return json(res, 409, { error: 'OTTO 收件箱未运行，先双击 Aily 收件箱工作台入口。' });
      const offer = host.issue(deps.session()!, id);
      if (!offer) return json(res, 409, { error: '已有 Aily 任务在处理或配对条件已变；未重派。' });
      writeFileSync(join(deps.data, 'otto-aily-invite.json'), JSON.stringify({ ...offer, channel: 'aily', createdAt: Date.now() }), { mode: 0o600 });
      return json(res, 200, { member: { id, name: deps.store.bot(id)?.name ?? 'Aily' }, expiresAt: offer.expiresAt, message: handoffText(origin, offer.code) });
    }
    if (path5.endsWith('/revoke')) { host.revoke(); return json(res, 200, { configured: false }); }
    return json(res, 404, { error: 'Unknown Aily action' });
  };
  return { route, host, state: () => ({ platform: 'aily', configured: host.enabled(), member: { id, name: deps.store.bot(id)?.name ?? 'Aily' } }), revoke: () => host.revoke(), close: () => {fixed?.close(); host.close();} };
}
