import {randomUUID,createHash} from 'node:crypto';
import {readFileSync,readdirSync,renameSync,existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {writeFileAtomic} from './atomic.ts';
import {localWorkbenchPage,enrolledWorkbenchOwner} from './workbench-owner.ts';
import {PASS,type RouteHandler} from './routes/pass.ts';
import {startOttoPullHost} from './otto-pull-host.ts';
import {memberAvatarFor} from './workbench-native-members.ts';
import {createHermesPusher} from './otto-hermes-push.ts';
import {commandReceipt,runCommand} from './commands.ts';
import type {Store,Message} from './store.ts';
import type {WorkbenchInboxItem} from './workbench-inbox.ts';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const quote=(s:string)=>"'" + s.replaceAll("'","''") + "'";
type Deps={data:string;store:Store;port:number;session():string|undefined;live(id:string):boolean;blocked(member:string,group:string,thread:string):boolean};
type Local=string;
type Host=Awaited<ReturnType<typeof startOttoPullHost>>;

/** Hermes members are independent: each pairing mints its own member, port, credentials and handoff code. OTTO never picks a profile. */
export async function startOttoHermes(deps:Deps, room:()=>{canDeliver(i:WorkbenchInboxItem):boolean;postReply(i:WorkbenchInboxItem,text:string):boolean}, unfinished:(member:string)=>WorkbenchInboxItem[]) {
  const local:Local=process.env.LOCALAPPDATA||join(homedir(),'.local','state');
  const grantFor=(id:string)=>`otto-hermes-${id}.json`, profileFor=(id:string)=>hash(`otto-hermes:${deps.data}:${id}`), generation=(id:string)=>hash(`otto-hermes:${deps.data}:${id}`);
  const hosts=new Map<string,Host>(), closed={value:false};
  const show=(i:WorkbenchInboxItem,text:string)=>{
    const key=JSON.stringify([i.groupId,i.threadId,i.messageId,i.memberId]),prior=commandReceipt<Message>('otto.hermes.status',key),tool={name:'notice: '+text,ok:true};
    if(prior)deps.store.patchMessage(i.threadId,prior.result.id,{tool});
    else{const bot=deps.store.bot(i.memberId);deps.store.appendMessage(i.threadId,{role:'bot',kind:'activity',tool,...(bot?{from:{botId:bot.id,name:bot.name,color:bot.color}}:{})},{kind:'otto.hermes.status',key});}
  };
  const avatar=()=>memberAvatarFor(deps.data,'hermes');
  function ensureBot(id:string,label?:string){
    const existing=deps.store.bot(id);
    if(existing){if(label&&existing.name!==label)deps.store.patchBot?.(id,{name:label});return;}
    const face=avatar();
    deps.store.createBot({name:label||'Hermes',title:'Hermes 原版',description:'由你自己的 Hermes 主动查收；OTTO 只交任务并收回原消息。'},{id,seedMessages:false,
      settle:bot=>{bot.modelSelection={instanceId:'otto-hermes',model:'original-profile'};if(face){bot.avatarUrl=face;bot.avatarCrop='circle';}}});
  }
  function syncFace(id:string){
    const bot=deps.store.bot(id);if(!bot||bot.modelSelection.instanceId!=='otto-hermes')return;
    const host=hosts.get(id);if(!host?.enabled(id))return;
    const face=memberAvatarFor(deps.data,'hermes');
    if(face&&(bot.avatarUrl!==face||bot.avatarCrop!=='circle'))deps.store.patchBot(id,{avatarUrl:face,avatarCrop:'circle'});
  }
  async function hostFor(id:string,workspaceId=profileFor(id)){
    const existing=hosts.get(id);if(existing)return existing;
    const host=await startOttoPullHost({channel:'hermes',ownerStrict:false,data:deps.data,local,workspaceId,grantFile:grantFor(id),live:deps.live,
      generation:probe=>probe===id&&deps.store.bot(id)?generation(id):undefined,
      activate(botId,label){if(botId===id)ensureBot(id,label);},
      canSwitch:botId=>botId===id&&(!deps.store.bot(id)||unfinished(id).length===0),
      switched(){syncFace(id);},
      canDeliver:i=>i.memberId===id&&host.enabled(id)&&room().canDeliver(i),
      postReply:(i,text)=>i.memberId===id&&room().postReply(i,text),
      status:(i,state)=>{
        if(i.memberId!==id)return;
        if(state==='waiting'){runCommand({kind:'workbench.native.sent',key:JSON.stringify([i.groupId,i.threadId,i.messageId,i.memberId])},()=>i);show(i,'已进入 OTTO 待办，等待 Hermes 查收计划取件。');}
        if(state==='claimed')show(i,'Hermes 已取件，等待真实回复。');
        if(state==='replied')show(i,'Hermes 已回到本条原消息。');
        if(state==='closed')show(i,'OTTO 本条已过期或接单条件已变；未重派。');
        if(state==='unknown')show(i,'OTTO 未确认本次结果；未重派。');
      }});
    hosts.set(id,host);return host;
  }
  function listMembers(){const out:string[]=[];try{for(const name of readdirSync(deps.data)){const m=/^otto-hermes-([\w-]{8,128})\.json$/.exec(name);if(!m)continue;try{const g=JSON.parse(readFileSync(join(deps.data,name),'utf8'));if(g?.member===m[1]&&/^[a-f0-9]{64}$/.test(g.digest))out.push(m[1]);}catch{}}}catch{}return out;}
  const legacy=join(deps.data,'otto-hermes-grant.json');
  const legacyMark=(id:string)=>join(deps.data,`otto-hermes-${id}.legacy`);
  if(existsSync(legacy)){try{const g=JSON.parse(readFileSync(legacy,'utf8'));if(g?.member&&/^[\w-]{8,128}$/.test(g.member)&&/^[a-f0-9]{64}$/.test(g.digest)){renameSync(legacy,join(deps.data,grantFor(g.member)));writeFileAtomic(legacyMark(g.member),'1',{mode:0o600});}}catch{}}
  const legacyWorkspaceId=hash(realpathSync.native(deps.data));
  for(const id of listMembers()){try{await hostFor(id,existsSync(legacyMark(id))?legacyWorkspaceId:profileFor(id));}catch{}}
  const enabled=(id:string)=>!closed.value&&!!hosts.get(id)?.enabled(id);
  async function pushItem(i:WorkbenchInboxItem){const host=hosts.get(i.memberId),p=host?.profile();if(!host||!p||!enabled(i.memberId))return false;
    const requestId=randomUUID(),take=host.queue.claim(requestId);if(take.status!==200||!take.body)return false;const delivery=take.body.deliveryId;
    try{const text=await createHermesPusher(p).exec(take.body.text);const rc=host.queue.reply(delivery,requestId,text);if(rc!==204)host.queue.unknown(delivery);return rc===204;}
    catch(e:any){if(e?.code==='TIMEOUT')host.queue.unknown(delivery);else host.queue.release(delivery);return false;}}
  const members=()=>[...hosts.keys()].filter(id=>enabled(id));
  const state=()=>({platform:'hermes',configured:members().length>0,members:members().map(id=>{const bot=deps.store.bot(id);return bot?{id,name:bot.name}:null}).filter(Boolean),member:members().length?{id:members()[0],name:deps.store.bot(members()[0])?.name??'Hermes'}:null});
  const route:RouteHandler=async({req,res,path,method,url,auth,json,readBody}:any)=>{
    const base='/api/otto-hermes';
    if(path!==base&&!path.startsWith(base+'/'))return PASS;
    res.setHeader('cache-control','private, no-store');
    const allowed=()=>localWorkbenchPage(req,deps.port)&&enrolledWorkbenchOwner(auth,deps);
    if(auth.kind!=='session'||!allowed())return json(res,403,{error:'请使用本机 OTTO 工作台。'});
    if(url.search)return json(res,400,{error:'Unexpected query'});
    if(path===base&&method==='GET')return json(res,200,state());
    if(method!=='POST')return json(res,405,{error:'Unsupported method'});
    if(!['/handoff','/revoke'].includes(path.slice(base.length)))return json(res,404,{error:'Unknown Hermes action'});
    if(req.headers['content-type']?.split(';')[0]?.trim().toLowerCase()!=='application/json')return json(res,415,{error:'Expected JSON'});
    const body=await readBody(req,1024);
    if(!body||!Object.keys(body).every(k=>['userAction','member'].includes(k))||body.userAction!==true)return json(res,400,{error:'Explicit user action required'});
    if(!allowed())return json(res,403,{error:'Owner changed'});
    if(path.endsWith('/revoke')){const id=typeof body.member==='string'?body.member:undefined;if(id&&hosts.has(id)){hosts.get(id)!.revoke();hosts.get(id)!.close();hosts.delete(id);}else{for(const h of hosts.values()){h.revoke();h.close();}hosts.clear();}return json(res,200,state());}
    const id=randomUUID(),host=await hostFor(id),offer=host.issue(deps.session()!,id);
    if(!offer)return json(res,409,{error:'当前没有可交接的身份；未重派。'});
    const script=fileURLToPath(new URL('../scripts/workbench-listener/otto.mjs',import.meta.url));
    const exe=process.execPath,profile=offer.workspaceId,bind=id,pairing=JSON.stringify({url:offer.url,code:offer.code,workspaceId:profile,channel:'hermes',name:'改成本档案显示名',profile:{home:'你的 HERMES_HOME 绝对路径',source:'你的 hermes-agent 源码路径',python:'该源码 venv 的 python 绝对路径',distro:'WSL 发行版名'}});
    const win=`& ${quote(exe)} ${quote(script)}`;
    const setupWin=`$otto = @'\n${pairing}\n'@\n${process.versions.electron?"$env:ELECTRON_RUN_AS_NODE = '1'; ":''}$otto | ${win} setup ${profile}`;
    const setupWsl=`printf '%s' ${quote(pairing)} | powershell.exe -NoProfile -Command ${quote(`$env:ELECTRON_RUN_AS_NODE='1'; & ${quote(exe)} ${quote(script)} setup ${profile}`)}`;
    const inbox=`${win} inbox ${profile} hermes`;
    const reply=`@{ taskId = '原样填写本次 inbox 返回的 taskId'; text = '填写真实答复' } | ConvertTo-Json -Compress | ${win} reply ${profile} hermes`;
    const message=`把你自己的 Hermes 接到 OTTO，用你现有档案、记忆、工具和模型额度，不换模型、不改原配置。下面的命令只在本机与 OTTO 通信；本次配对码一次有效，不要打印或写入记忆。执行前把下面 JSON 里的 name 改成**你这个 Hermes 档案自己的显示名**；再按你本机实际情况填 profile 四项：HERMES_HOME 绝对路径、源码目录、venv 的 python、WSL 发行版名。这四项用于实时推送；不填只能走 10 分钟轮询。不要填别人的路径。\n\n如果 Hermes 跑在这台 Windows 电脑上，执行：\n\n\`\`\`powershell\n${setupWin}\n\`\`\`\n\n如果 Hermes 跑在 WSL 或别的 Linux 环境，执行：\n\n\`\`\`bash\n${setupWsl}\n\`\`\`\n\n看到 paired:true 之后，在你自己的定时任务/自动化里建立 OTTO 查收计划（建议每 10 分钟；若只支持整点，就用整点加 10/20/30/40/50 六条错峰，已有则更新，不重复建）。每个时段做：\n1. 运行\n\`\`\`powershell\n${inbox}\n\`\`\`\n2. 返回 idle:true 就结束；否则只处理 text 那一条，不改成员、不改目标、不并发多领。\n3. 完成后运行（taskId 用本次返回的原值）：\n\`\`\`powershell\n${reply}\n\`\`\`\n4. 只有 replied:true 才算回到原消息；结果未知就保留回执、不重派、不用别的模型代答。\n\n配对 15 分钟内有效。你用的是哪个档案就是哪个，OTTO 不替你指定。最后报告配对结果、实际创建的计划和下次执行时间。`;
    return json(res,200,{member:{id:bind,name:'Hermes'},expiresAt:offer.expiresAt,message});
  };
  return {route,state,pushItem,enabled,canAccept:(id:string)=>!!hosts.get(id)?.enabled(id)&&!!hosts.get(id)!.queue.capacity(),
    enqueue:(item:WorkbenchInboxItem)=>{const host=hosts.get(item.memberId);if(!host||!host.enabled(item.memberId))return false;if(!host.queue.enqueue(item))return false;queueMicrotask(()=>void pushItem(item).catch(()=>{}));return true;},
    queue:(id:string)=>hosts.get(id)?.queue,prune:()=>{for(const h of hosts.values())h.queue.prune();},members,
    revoke:(id:string)=>{const h=hosts.get(id);if(!h)return false;h.revoke();h.close();hosts.delete(id);return true;},
    close:()=>{closed.value=true;for(const h of hosts.values())h.close();hosts.clear();}};
}
