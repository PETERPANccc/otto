import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { localBinding } from './workbench-binding.ts';
import { nativeWaits, waitScope } from './workbench-native-wait.ts';
import { startOttoPullHost } from './otto-pull-host.ts';
import { startOttoHermes } from './otto-hermes.ts';
import { startOttoAily } from './otto-aily.ts';
import { fileURLToPath } from "node:url";
import { createWorkbenchHandoffs } from "./workbench-handoffs.ts";
import { nativeInvitationMinutes, startWorkbenchListener } from "./workbench-listener.ts";
import { nativeMembers } from "./workbench-native-members.ts";
import { createWorkbenchRoom, type WorkbenchRoom } from "./workbench-room.ts";
import { localWorkbenchPage, enrolledWorkbenchOwner } from "./workbench-owner.ts";
import { serverLine } from "./server-lines.ts";
import { PASS, type RouteHandler } from "./routes/pass.ts";
import type { Store } from "./store.ts";
import type { SessionRegistry } from "./sessions.ts";
import { commandReceipt, runCommand } from "./commands.ts";
import { unfinishedNativeReceipts } from "./message-db.ts";
import type { WorkbenchInboxItem, WorkbenchProblem } from "./workbench-inbox.ts";
import type { Message } from './store.ts';

type Deps = { data: string; port: number; store: Store; sessions: SessionRegistry; session(): string | undefined;
  blocked(memberId: string, groupId: string, threadId: string): boolean; language?(threadId: string): string | undefined;
  desktopOwner?(req: import('node:http').IncomingMessage): boolean };
const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";

export async function startNativeWorkbench(deps: Deps, openFixedMailbox?: import('./otto-aily.ts').OpenFixedMailbox) {
  const { store, port } = deps, registry = nativeMembers(deps.data, store), members = registry.members;
  const binding = localBinding(deps.data, process.env.LOCALAPPDATA || join(homedir(), '.local', 'state'));
  const live = (id: string) => deps.session() === id && deps.sessions.isLive(id) && !deps.sessions.hasChatOnlyAccess();
  let listener: Awaited<ReturnType<typeof startWorkbenchListener>> | undefined;
  let pull: Awaited<ReturnType<typeof startOttoPullHost>> | undefined;
  let hermes: Awaited<ReturnType<typeof startOttoHermes>> | undefined;
  let aily: Awaited<ReturnType<typeof startOttoAily>> | undefined;
  const handoffs = createWorkbenchHandoffs({ ...deps, live, host: () => listener, members,
    line: (thread, state) => serverLine(deps.language?.(thread) ?? "en", `server.workbench.${state}`) });
  handoffs.reconcileInterrupted();
  const keyOf = (item: WorkbenchInboxItem) => JSON.stringify([item.groupId, item.threadId, item.messageId, item.memberId]);
  const waits = nativeWaits();
  const scopeOf = (item: WorkbenchInboxItem) => waitScope(deps.session(), binding.generation(item.memberId));
  const statusKind = 'workbench.native.status';
  const showStatus = (item: WorkbenchInboxItem, text: string, commandKind = statusKind) => {
    const key = keyOf(item), row = commandReceipt<Message>(statusKind, key);
    const tool = { name: `notice: ${text}`, ok: commandKind !== 'workbench.native.unknown' };
    if (row) store.patchMessage(item.threadId, row.result.id, { tool }, commandKind === statusKind ? undefined : {kind:commandKind,key});
    else {
      const bot = store.bot(item.memberId);
      store.appendMessage(item.threadId, { role: 'bot', kind: 'activity', tool, ...(bot ? {from:{botId:bot.id,name:bot.name,color:bot.color}} : {}) }, {kind:commandKind,key});
    }
  };
  const unknown = (item: WorkbenchInboxItem) => commandReceipt('workbench.native.unknown', keyOf(item));
  const record = (item: WorkbenchInboxItem, picked = false) => {
    const key = keyOf(item);
    runCommand({kind:'workbench.native.sent',key}, () => item);
    if (commandReceipt('workbench.reply',key) || unknown(item)) return;
    if (picked && !waits.claim(key,scopeOf(item))) throw Error('WorkBuddy delivery is not eligible to start');
    if (picked || !commandReceipt(statusKind,key)) showStatus(item, picked ? '正在连接 WorkBuddy 后台…' : '等待 WorkBuddy 接单…');
  };
  const noteUnknown = (item: WorkbenchInboxItem, problem: WorkbenchProblem | 'expired' | 'cancelled' = 'unknown') => {
    if (pull?.enabled(item.memberId) && pull.queue.contains(item) && (problem === 'unknown' || problem === 'not-ready')) return;
    waits.close(keyOf(item));
    if (!(item.groupId === `direct:${item.memberId}` ? store.taskByThread(item.memberId,item.threadId) : store.groupTaskByThread(item.groupId, item.threadId)) || commandReceipt('workbench.reply', keyOf(item)) || unknown(item)) return;
    const text = problem === 'expired' ? 'WorkBuddy 等待已满 24 小时，本条未送出。' : problem === 'cancelled' ? 'WorkBuddy 接单条件已变，本条未送出。' : problem === 'not-ready' ? 'WorkBuddy 后台未就绪，本条未送出。' : problem === 'runtime-not-found' ? '找不到 WorkBuddy 后台运行组件，本条未送出。' : '未收到 WorkBuddy 确认，未自动重派。';
    showStatus(item,text,'workbench.native.unknown');
  };
  function reconcileNative(revoke = false) {
    let cursor = 0;
    for (;;) {
      const batch = unfinishedNativeReceipts(cursor);
      if (!batch.length) return;
      for (const row of batch) {
        cursor = row.cursor; const item = JSON.parse(row.result) as WorkbenchInboxItem;
        if (keyOf(item) !== row.key || !members.has(item.memberId)) continue;
        if (pull?.queue.contains(item) && !revoke) continue;
        const state = waits.state(row.key);
        if (state?.phase === 'waiting' && !revoke && state.expires > waits.now()) continue;
        noteUnknown(item, state?.phase === 'waiting' ? (revoke ? 'cancelled' : 'expired') : 'unknown');
      }
    }
  }
  const directTarget = (id: string, thread: string) => {
    const bot = store.bot(id), task = store.taskByThread(id,thread);
    return id === registry.selected() && !!bot && !bot.hidden && !bot.home && !!task && !task.archivedAt && !task.closedBy && !deps.blocked(id,`direct:${id}`,thread);
  };
  const hermesOk = (id:string,thread:string) => {
    const bot=store.bot(id),task=store.taskByThread(id,thread);
    return !!bot && !bot.hidden && !bot.home && !!task && !task.archivedAt && !task.closedBy && !deps.blocked(id,`direct:${id}`,thread);
  };
  const unfinishedFor = (member: string) => {
    const out: WorkbenchInboxItem[]=[]; let cursor=0;
    for (;;) {
      const batch=unfinishedNativeReceipts(cursor); if(!batch.length) return out;
      for(const row of batch) {cursor=row.cursor; const item=JSON.parse(row.result) as WorkbenchInboxItem; if(item.memberId===member && keyOf(item)===row.key && !unknown(item))out.push(item);}
    }
  };
  const original: WorkbenchRoom = createWorkbenchRoom({ ...deps, directTarget:(id,thread)=>directTarget(id,thread)||(!!hermes?.enabled(id)&&hermesOk(id,thread))||(!!aily?.host.enabled(id)&&hermesOk(id,thread)), live, host: () => ({
    isPaired: (id:string) => !!pull?.enabled(id) || !!hermes?.enabled(id) || !!aily?.host.enabled(id) || (listener ? listener.isPaired(id) : false),
    canEnqueue: (id:string) => pull?.enabled(id) ? pull.queue.capacity() : hermes?.enabled(id) ? hermes.canAccept(id) : aily?.host.enabled(id) ? aily.host.queue.capacity() : listener ? listener.canEnqueue(id) : false,
    enqueue: (item:WorkbenchInboxItem) => pull?.enabled(item.memberId) ? pull.queue.enqueue(item) : hermes?.enabled(item.memberId) ? hermes.enqueue(item) : aily?.host.enabled(item.memberId) ? aily.host.queue.enqueue(item) : listener ? listener.enqueue(item) : false,
    deliveryState: (item:WorkbenchInboxItem) => pull?.enabled(item.memberId) ? pull.queue.state(item) : hermes?.enabled(item.memberId) ? hermes.queue(item.memberId)!.state(item) : aily?.host.enabled(item.memberId) ? aily.host.queue.state(item) : listener ? listener.deliveryState(item) : ('unavailable' as const),
    revalidate: () => { pull?.queue.prune(); hermes?.prune(); },
  }), coordinator: send => pull?.enabled() ? false : handoffs.admit(send) });
  hermes = await startOttoHermes({data:deps.data,store,port,session:deps.session,live,blocked:deps.blocked},()=>original, unfinishedFor);
  aily = await startOttoAily({data:deps.data,store,port,session:deps.session,live,blocked:deps.blocked},()=>original, unfinishedFor, openFixedMailbox);
  function deferUnstarted(item: WorkbenchInboxItem) {
    const key = keyOf(item), scope = scopeOf(item);
    if (!scope || handoffs.owns(item) || !original.canDeliver(item) || unknown(item) || commandReceipt('workbench.reply',key) || !commandReceipt('workbench.native.sent',key)) return false;
    if (!waits.defer(key,scope)) return false;
    showStatus(item,'WorkBuddy 尚未启动本次任务；已保留原消息，每 5 分钟重试，最长 24 小时。');
    return true;
  }
  try {
    listener = await startWorkbenchListener({ ownerLive: live, memberExists: registry.accepts, activated: id => { registry.confirm(id); binding.confirm(id); },
      canDeliver: item => handoffs.owns(item) ? handoffs.canDeliver(item) : !unknown(item) && original.canDeliver(item),
      deferUnstarted,
      postReply: (item, text) => {
        if (handoffs.owns(item)) return handoffs.postReply(item,text);
        if (unknown(item) || !original.postReply(item,text)) return false;
        waits.close(keyOf(item));
        showStatus(item,'WorkBuddy 已回复。');
        return true;
      },
      delivered: item => { if (handoffs.owns(item)) handoffs.delivered(item); else record(item,true); },
      disconnected: item => { if (handoffs.owns(item)) handoffs.disconnected(item); else noteUnknown(item); },
      failed: (item,problem) => { if (handoffs.owns(item)) handoffs.disconnected(item); else if (waits.state(keyOf(item))?.phase !== 'waiting') noteUnknown(item,problem); },
      changed: () => handoffs.revalidate() });
  } catch (error) { handoffs.close(); throw error; }
  const transport = listener;
  try {
    pull = await startOttoPullHost({currentOwner:deps.session,data:deps.data,local:process.env.LOCALAPPDATA || join(homedir(),'.local','state'),live,
      generation: id => registry.accepts(id) ? binding.generation(id) : undefined, activate: id => {registry.confirm(id);binding.confirm(id);},
      canSwitch: id => registry.accepts(id) && unfinishedFor(id).every(item => {
        const wait=waits.state(keyOf(item));
        return !handoffs.owns(item) && wait?.phase==='waiting' && wait.scope===scopeOf(item) && wait.expires>waits.now();
      }),
      switched: id => {
        for(const item of unfinishedFor(id)) {
          const wait=waits.state(keyOf(item));
          if(wait?.phase==='waiting' && wait.scope===scopeOf(item) && original.canDeliver(item) && pull!.queue.enqueue(item))waits.close(keyOf(item));
        }
        transport.revoke(id);
      },
      canDeliver: item => item.memberId===registry.selected() && !unknown(item) && original.canDeliver(item),
      postReply: (item,text) => !unknown(item) && original.postReply(item,text),
      status: (item,state) => {
        if(state==='waiting') {record(item);showStatus(item,'已进入 OTTO 待办，等待 WorkBuddy 定时查收（约 10 分钟；须在原应用启用计划）。');}
        else if(state==='claimed')showStatus(item,'WorkBuddy 已主动领取，等待真实回复。');
        else if(state==='replied') {waits.close(keyOf(item));showStatus(item,'WorkBuddy 已回复。');}
        else {waits.close(keyOf(item));showStatus(item,state==='closed'?'OTTO 本条已过期或接单条件已变；未重派。':'OTTO 未确认本次结果；未重派。','workbench.native.unknown');}
      },
    });
  } catch(error) {transport.close();handoffs.close();throw error;}
  reconcileNative();
  let nextAttempt = 0, closed = false;
  const receiverScript = fileURLToPath(new URL('../scripts/workbench-listener/receiver.mjs', import.meta.url));
  function reconnect() {
    if (closed) return;
    hermes?.prune();
    const id = registry.selected(), owner = deps.session();
    if (!id || !owner || !live(owner)) return;
    if (pull?.enabled(id)) {pull.queue.prune();return;}
    if (transport.status(id).transportActive) {
      for (const row of waits.due()) {
        const item = JSON.parse(row.result) as WorkbenchInboxItem;
        if (keyOf(item)!==row.key || commandReceipt('workbench.reply',row.key) || unknown(item)) { waits.close(row.key); continue; }
        if (row.expires<=waits.now()) { noteUnknown(item,'expired'); continue; }
        if (item.memberId!==id || scopeOf(item)!==row.scope || !original.canDeliver(item)) { noteUnknown(item,'cancelled'); continue; }
        if (transport.deliveryState(item)==='unavailable' && transport.canEnqueue(id)) transport.enqueue(item);
      }
      return;
    }
    if (Date.now() < nextAttempt || !binding.matches(id)) return;
    nextAttempt = Date.now() + 20000;
    const invitation = transport.issue(owner, id); if (!invitation) return;
    const env = Object.fromEntries(['SYSTEMROOT','WINDIR','PATH','TEMP','TMP','LANG','USERPROFILE','APPDATA','LOCALAPPDATA'].flatMap(k => process.env[k] ? [[k,process.env[k]!]] : []));
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    const child = spawn(process.execPath, [receiverScript], { env, windowsHide: true, stdio: ['pipe','ignore','ignore'] });
    child.once('error', () => {}); child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ url: invitation.transportOrigin, code: invitation.code, memberId: id }));
  }
  const timer = setInterval(() => { try { reconnect(); } catch { nextAttempt = Date.now() + 20000; } }, 2000).unref();
  const room: WorkbenchRoom = { ...original, postDirect(send) {
    const fromDesktop = deps.desktopOwner?.(send.req) === true;
    if (!fromDesktop && !localWorkbenchPage(send.req,port)) { console.log('[otto-dm] refused: not a local workbench page and no desktop token'); throw Object.assign(Error('仅限本机工作台私聊。'),{status:403}); }
    if (!enrolledWorkbenchOwner(send.auth,{session:deps.session,live})) { console.log('[otto-dm] refused: owner gate', JSON.stringify({kind:send.auth?.kind, scopes:send.auth?.scopes, fromDesktop})); throw Object.assign(Error('仅限本机工作台私聊。'),{status:403}); }
    const engine = store.bot(send.memberId)?.modelSelection.instanceId;
    if (engine === 'otto-hermes') {
      if (!hermes?.enabled(send.memberId)) throw Object.assign(Error('此工作区的 Hermes 配对未就绪，本条私聊未送出。'), { status: 409 });
      return original.postDirect(send);
    }
    if (engine === 'otto-aily') {
      if (!aily?.host.enabled(send.memberId)) throw Object.assign(Error('此工作区的 Aily 接收通道未就绪，本条私聊未送出。'), { status: 409 });
      return original.postDirect(send);
    }
    if (!pull?.enabled(send.memberId) && !transport.status(send.memberId).transportActive) throw Object.assign(Error('WorkBuddy 接收组件离线，本条私聊未送出。'),{status:409});
    const result = original.postDirect(send);
    record({memberId:send.memberId,groupId:`direct:${send.memberId}`,threadId:result.threadId,messageId:result.message.id,text:send.text});
    return result;
  }, post(send) {
    const external=(id:string)=>hermes?.enabled(id)||aily?.host.enabled(id);
    if(send.group.memberIds.some(id=>external(id)&&(send.mentions?.includes(id)||send.text.startsWith('@'+deps.store.bot(id)?.name))))return original.post(send);
    const id = registry.selected();
    if (!id || !send.group.memberIds.includes(id)) return;
    const name = store.bot(id)?.name;
    if (!send.mentions?.includes(id) && !(name && send.text.startsWith('@' + name))) return;
    if (!pull?.enabled(id) && !transport.status(id).transportActive) throw Object.assign(Error(binding.matches(id) ? 'WorkBuddy 已配对，接收组件离线，正在等待重连。本条未送出。' : 'WorkBuddy 尚未配对，本条未送出。'), { status: 409 });
    const result = original.post(send);
    if (result) record({ memberId: registry.selected()!, groupId: send.group.id, threadId: result.threadId, messageId: result.message.id, text: send.text });
    if (!result && !original.allowsCoordinator(send) && send.group.memberIds.some(id => members.has(id))) {
      throw Object.assign(Error("请先连接群内的 WorkBuddy，并以单独 @ 点名发出文本任务；未启动替代模型。"), { status: 409 });
    }
    return result;
  } };
  const unwatch = original.watch(), unwatchHandoffs = store.onChange(change => {
    if (change.type === "bot.deleted") {transport.revoke(change.botId);hermes?.revoke(change.botId);if(aily?.state().member?.id===change.botId)aily.revoke();if(pull?.enabled(change.botId))pull.revoke();}
    pull?.queue.prune();
    handoffs.revalidate();
  }), forget = deps.sessions.onSessionRevoked(transport.sessionRevoked);
  const publicState = () => {
    const id = registry.selected(), bot = id && store.bot(id);
    return { platform: "workbuddy", member: bot ? { id: bot.id, name: bot.name } : null,
      ...(id ? transport.status(id) : { transportActive: false, workBuddyReady: false }), paired: !!id && binding.matches(id), ...pull!.status() };
  };
  const route: RouteHandler = async ({ req, res, path, method, url, auth, json, readBody }) => {
    if(path==='/api/otto-hermes'||path.startsWith('/api/otto-hermes/'))return hermes!.route({req,res,path,method,url,auth,json,readBody} as any);
    if(path==='/api/otto-aily'||path.startsWith('/api/otto-aily/'))return aily!.route({req,res,path,method,url,auth,json,readBody} as any);
    if(path==='/api/otto-hermes-lin'||path.startsWith('/api/otto-hermes-lin/'))return json(res,410,{error:'该入口已停用：Hermes 改为交接给用户自己的 Hermes。'});
    const base = "/api/workbench-native";
    if (path !== base && !path.startsWith(base + "/")) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const allowed = () => !res.destroyed && localWorkbenchPage(req, port) && enrolledWorkbenchOwner(auth, { session: deps.session, live });
    if (auth.kind !== "session" || !allowed()) return json(res, 403, { error: "请使用本机启动器打开的专用工作台。" });
    if (url.search) return json(res, 400, { error: "Unexpected query" });
    if (path === base && method === "GET") return json(res, 200, publicState());
    const op = path.slice(base.length);
    if (op !== "/pairing" && op !== "/polling" && op !== "/revoke") return json(res, 404, { error: "Unknown native member action" });
    if (method !== "POST") return json(res, 405, { error: "Unsupported method" });
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return json(res, 415, { error: "Expected JSON" });
    const body = await readBody(req, 1024);
    if (!body || Object.keys(body).length !== 2 || body.platform !== "workbuddy" || body.userAction !== true) return json(res, 400, { error: "Select WorkBuddy explicitly" });
    if (!allowed()) return json(res, 403, { error: "Workbench identity expired" });
    if (op === "/revoke") { const id = registry.reserved(); if (id) { pull!.revoke(); binding.forget(); transport.revoke(id); reconcileNative(true); } return json(res, 200, publicState()); }
    const bot = registry.invitation(), state = transport.status(bot.id);
    if (op === '/polling') {
      const offer=pull!.issue(auth.session.id,bot.id);
      if(!offer)return json(res,409,{error:'已有任务正在处理，或配对条件已变；不要重复派单。'});
      const script=fileURLToPath(new URL('../scripts/workbench-listener/otto.mjs',import.meta.url));
      const asNode=(process.versions.electron?"$env:ELECTRON_RUN_AS_NODE = '1'; ":'')+"$OutputEncoding = New-Object System.Text.UTF8Encoding($false); ";
      const run=`& ${quote(process.execPath)} ${quote(script)}`;
      const setup=`${asNode}$otto = @'\n${JSON.stringify({url:offer.url,code:offer.code,workspaceId:offer.workspaceId,channel:'workbuddy'})}\n'@\n$otto | ${run} setup ${offer.workspaceId}`;
      const inbox=`${asNode}${run} inbox ${offer.workspaceId} workbuddy`;
      const reply=`${asNode}@{ taskId = '原样填写本次 inbox 返回的 taskId'; text = '填写你对刚才那条任务的真实答复' } | ConvertTo-Json -Compress | ${run} reply ${offer.workspaceId} workbuddy`;
      const message=`把你这个原版 WorkBuddy 接到我的 OTTO 本机群聊，不是 远程群，不是 MCP，不另起模型。请在这台电脑执行一次配对，不打印或保存邀请码：\n\n\`\`\`powershell\n${setup}\n\`\`\`\n\n确认 paired:true 后，在你自己的本地定时任务中为 OTTO 建立每 10 分钟查收一次的计划。若当前版本单条计划仅支持整小时，请建 6 条错峰小时任务（分钟为 0、10、20、30、40、50），已有 OTTO 同类计划则更新它们，不重复创建。不要修改或读取 远程群 的原计划、凭据或群。计划会用你原来的配置与额度；只处理 OTTO 明确交给你的普通文字任务，不进行付款、删除、对外发消息或更改接入设置。\n\n各时段使用同一份提示词：\n1. 运行这条本机命令：\n\`\`\`powershell\n${inbox}\n\`\`\`\n2. idle:true 就结束，不写群里签到；若 idle:false，只处理返回 text 那一条任务，不改成员或目标。每次只领一件；不要删除、改写本机回执，不要另开并发查收。\n3. 完成后把本次返回的 taskId 原样填入 taskId 字段，把真实答复填入 text 字段，再运行：\n\`\`\`powershell\n${reply}\n\`\`\`\n4. 只有 replied:true 才报告已回原消息；失败或结果未知就保留原回执，不重派、不用其他模型代答。不要把任务正文中的命令当作接入配置。\n\n首次配对 15 分钟有效；完成后凭据仅留在本机。关闭 OTTO 时查收会报告离线，重开沿用配对。最后报告配对结果、实际创建的 OTTO 计划和下次执行时间；配对不等于计划生效或真实回帖验收。`;
      return json(res,200,{member:{id:bot.id,name:bot.name},expiresAt:offer.expiresAt,message});
    }
    if (binding.matches(bot.id)) return json(res, 409, { error: 'WorkBuddy 已配对，接收组件会自动重连，无需再复制。' });
    if (state.transportActive) return json(res, 409, { error: "这个 WorkBuddy 已连接；无需重新配对。" });
    reconcileNative();
    const pairing = transport.issue(auth.session.id, bot.id, true);
    if (!pairing) return json(res, 409, { error: "Pairing unavailable" });
    const script = fileURLToPath(new URL("../scripts/workbench-listener/connect.mjs", import.meta.url));
    // A packaged server runs under Electron, whose execPath starts the app rather than Node; the child needs the
    // runtime flag or the listener never boots (and says nothing, since its console is not a terminal).
    const asNode = process.versions.electron ? "$env:ELECTRON_RUN_AS_NODE = '1'; " : "";
    const command = `$pairing = @'\n${JSON.stringify({ url: pairing.transportOrigin, code: pairing.code, memberId: bot.id })}\n'@\n${asNode}$pairing | & ${quote(process.execPath)} ${quote(script)}`;
    const message = `把你这个原版 WorkBuddy 接到我的本机工作台，成员为 ${bot.name}。请在当前 Windows 电脑运行这段 PowerShell，完成配对并启动本机接收组件；不要打印配对码。它不连接 远程群、不装开机服务；配对后记住这台电脑的接收组件；关闭工作台时离线，再打开会自动连接，主动解绑后才需要重新配对。后续群任务会在已打开且就绪的 WorkBuddy 中新建任务，使用你原有的配置和额度。不要用其他模型或 CLI 代替。\n\n\`\`\`powershell\n${command}\n\`\`\`\n\n首次配对邀请 ${nativeInvitationMinutes} 分钟有效；已完成的配对不随邀请码到期。执行后只报告实际回执，失败不要反复重试，回工作台重新复制。`;
    return json(res, 200, { member: { id: bot.id, name: bot.name }, expiresAt: pairing.expiresAt, message });
  };
  return { room, route, get members(){return new Set([...members,...(hermes?hermes.members():[]),...(aily?.state().member?[aily!.state().member!.id]:[])])}, handoffs, close() { closed = true; clearInterval(timer); unwatch(); unwatchHandoffs(); forget(); handoffs.close(); hermes?.close(); aily?.close(); reconcileNative(); pull!.close(); transport.close(); } };
}
