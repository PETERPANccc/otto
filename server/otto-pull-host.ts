import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { json, readBody } from './harness/http.ts';
import { fromBrowser, isProxied } from './request-auth.ts';
import type { WorkbenchInboxItem } from './workbench-inbox.ts';
import { ottoPullQueue } from './otto-pull-queue.ts';

type Grant = { profile?:{home:string;source:string;python:string;distro:string;user?:string}; version:1; owner:string; member:string; generation:string; digest:string };
type Options = { workspaceId?:string; grantFile?:string; currentOwner?:()=>string|undefined; ownerStrict?:boolean; channel?:'workbuddy'|'hermes'|'aily'; data:string; local:string; live(owner:string):boolean; generation(member:string):string|undefined; activate(member:string,label?:string):void;
  canDeliver(i:WorkbenchInboxItem):boolean; postReply(i:WorkbenchInboxItem,text:string):boolean; canSwitch(member:string):boolean; switched(member:string):void;
  status(i:WorkbenchInboxItem,state:'waiting'|'claimed'|'replied'|'unknown'|'closed'):void };
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const same=(a:string,b:string)=>a.length===b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const shape=(v:any,keys:string[])=>!!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k));

function validProfile(p:any):p is NonNullable<Grant['profile']> {
  const fields=['home','source','python','distro'];
  return !!p && shape(p,Object.hasOwn(p,'user')?[...fields,'user']:fields) &&
    ['home','source','python'].every(k=>typeof p[k]==='string' && p[k].startsWith('/') && p[k].length<512 && !/[\x00-\x1f\x7f]/.test(p[k])) &&
    typeof p.distro==='string' && /^[\w.-]{1,64}$/.test(p.distro) && (p.user===undefined || typeof p.user==='string' && /^[\w.-]{1,64}$/.test(p.user));
}

/** A member-scoped local pull channel. It grants no workspace browsing, terminal, model, schedule or Pachat API. */
export async function startOttoPullHost(options:Options) {
  const channel=options.channel??'workbuddy';
  if(channel!=='workbuddy'&&channel!=='hermes'&&channel!=='aily')throw Error('Unsupported OTTO channel');
  const workspaceId=options.workspaceId??hash(realpathSync.native(options.data));
  const home=join(options.local,'OTTO','otto',channel,workspaceId);
  const descriptor=join(home,'endpoint.json'), file=join(options.data,options.grantFile??`otto-${channel}-grant.json`);
  let grant:Grant|undefined, closed=false, origin='', pending:{owner:string;member:string;hash:string;expires:number}|undefined;
  let lastSeen:number|undefined;
  try {
    const st=lstatSync(file); if(!st.isFile() || st.isSymbolicLink() || st.nlink!==1 || st.size>4096) throw Error('OTTO grant unavailable');
    const value=JSON.parse(readFileSync(file,'utf8'));
    if(value!==null) {
      const fields=['version','owner','member','generation','digest'];
      const hasProfile=Object.hasOwn(value,'profile');
      if(hasProfile && (channel!=='hermes' || !validProfile(value.profile)))throw Error('OTTO grant unavailable');
      if(!shape(value,hasProfile?[...fields,'profile']:fields) || value.version!==1 || !['owner','member','generation','digest'].every(k=>typeof value[k]==='string') || !/^[a-f0-9]{64}$/.test(value.digest)) throw Error('OTTO grant unavailable');
      grant=value;
    }
  } catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
  const enabled=(member?:string)=>!closed && !!grant && (!member || grant.member===member) && (options.ownerStrict===false || options.live(options.currentOwner ? options.currentOwner() ?? '' : grant.owner)) && options.generation(grant.member)===grant.generation;
  const scope=()=>enabled()?hash(JSON.stringify([grant!.owner,grant!.member,grant!.generation,grant!.digest])):undefined;
  const queue=ottoPullQueue({channel,scope,canDeliver:i=>enabled(i.memberId)&&options.canDeliver(i),postReply:options.postReply,status:options.status});
  const reject=(res:ServerResponse,status:number)=>json(res,status,{error:'OTTO request refused; nothing was reassigned.'});
  async function handle(req:IncomingMessage,res:ServerResponse) {
    res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
    const h=req.headers;
    if(closed || h.host!==origin.slice(7) || req.socket.remoteAddress!=='127.0.0.1' || fromBrowser(req) || isProxied(req) || h.origin!==undefined || h.cookie!==undefined || h.referer!==undefined || Object.keys(h).some(k=>k.startsWith('x-otto-'))) return reject(res,403);
    if(!['/otto/v1/pair','/otto/v1/claim','/otto/v1/reply','/otto/v1/status'].includes(req.url??''))return reject(res,404);
    if(req.method!=='POST')return reject(res,405);
    if(h['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')return reject(res,415);
    if(req.url==='/otto/v1/pair') {
      if(h.authorization!==undefined)return reject(res,403);
      const body=await readBody(req,1024);
      const p=pending;
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['code','workspaceId','name','profile'].includes(k)) || body.workspaceId!==workspaceId || typeof body.code!=='string')return reject(res,400);
      if(!p || p.expires<=Date.now() || !same(hash(body.code),p.hash) || (channel!=="aily" && !options.live(p.owner)))return reject(res,401);
      if(queue.outstanding()>0 || !options.canSwitch(p.member))return reject(res,409);
      const label=typeof body.name==='string'&&body.name.trim()?body.name.trim():'';
      if(label && (Buffer.byteLength(label)>96 || /[\u0000-\u001f\u007f]/.test(label)))return reject(res,400);
      options.activate(p.member, label || undefined);
      const generation=options.generation(p.member);if(!generation)return reject(res,409);
      const token='otto_'+randomBytes(32).toString('base64url');
      const prof=channel==='hermes' && validProfile(body.profile)?body.profile:undefined;const next:Grant={version:1,owner:p.owner,member:p.member,generation,digest:hash(token),...(prof?{profile:prof}:{})} as Grant;
      queue.revoke();writeFileAtomic(file,JSON.stringify(next),{mode:0o600});grant=next;pending=undefined;lastSeen=Date.now();
      options.switched(next.member);
      return json(res,200,{workspaceId,memberId:next.member,token});
    }
    const token=/^Bearer (otto_[A-Za-z0-9_-]{43})$/.exec(h.authorization??'')?.[1];
    if(!enabled() || !token || !same(hash(token),grant!.digest))return reject(res,401);
    const authScope=scope();const body=await readBody(req,12288);
    if(!enabled() || authScope!==scope())return reject(res,401);
    lastSeen=Date.now();
    if(req.url==='/otto/v1/status')return shape(body,[])?json(res,200,{workspaceId,memberId:grant!.member,mode:'scheduled-pull',lastSeen}):reject(res,400);
    if(req.url==='/otto/v1/claim') {
      if(!shape(body,['requestId']))return reject(res,400);
      const r=queue.claim(body.requestId);
      return r.status===200?json(res,200,r.body):r.status===204?res.writeHead(204).end():reject(res,r.status);
    }
    if(!shape(body,['deliveryId','requestId','text']))return reject(res,400);
    const status=queue.reply(body.deliveryId,body.requestId,body.text);
    return status===204?res.writeHead(204).end():reject(res,status);
  }
  const server=createServer({maxHeaderSize:4096,requestTimeout:10000,headersTimeout:10000,keepAliveTimeout:1000},(req,res)=>{
    void handle(req,res).catch(e=>{if(res.headersSent){res.destroy();return;}reject(res,e?.status===413?413:400);});
  });
  server.maxConnections=16;
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});});
  const address=server.address();if(!address || typeof address==='string')throw Error('OTTO local address unavailable');
  origin=`http://127.0.0.1:${address.port}`;
  mkdirSync(home,{recursive:true,mode:0o700});
  writeFileAtomic(descriptor,JSON.stringify({version:1,workspaceId,origin}),{mode:0o600});
  return {workspaceId,channel,descriptor,queue,enabled,
    issue(owner:string,member:string) {
      if(closed || (channel!=="aily" && !options.live(owner)) || queue.outstanding()>0 || !options.canSwitch(member))return null;
      const code='ottopair_'+randomBytes(24).toString('base64url'),expiresAt=Date.now()+15*60000;
      pending={owner,member,hash:hash(code),expires:expiresAt};
      return {url:origin,code,workspaceId,channel,expiresAt};
    },
    profile() { return grant?.profile; },
    status() { return {mode:enabled()?'scheduled-pull':'background-push',pullConfigured:enabled(),lastPullAt:lastSeen??null}; },
    revoke() {queue.revoke();pending=undefined;grant=undefined;lastSeen=undefined;writeFileAtomic(file,'null',{mode:0o600});},
    close() {closed=true;pending=undefined;server.close();server.closeAllConnections();},
  };
}
