import {spawn} from 'node:child_process';
import {join,dirname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const here=dirname(fileURLToPath(import.meta.url));
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
export type Profile={home:string;source:string;python:string;distro:string;user?:string};
const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const safe=(v:unknown):v is string=>typeof v==='string'&&v.startsWith('/')&&!/[\u0000-\u001f\u007f]/.test(v)&&v.length<512;

/** One live worker process per push: turn, then the private submit commit, then the terminal receipt. */
let lastDetail='';
export function createHermesPusher(profile:Profile,workerPath=join(here,'../scripts/hermes-worker/hermes-native-worker.py')){
  if(!safe(profile.home)||!safe(profile.source)||!safe(profile.python)||!/^[\w.-]{1,64}$/.test(profile.distro))throw Error('Hermes profile unavailable');
  const wslPath=(p:string)=>{const m=/^([A-Za-z]):[\\/](.*)$/.exec(p);if(!m)throw Error('Worker must be on a Windows drive');return '/mnt/'+m[1].toLowerCase()+'/'+m[2].replaceAll('\\','/');};
  const workerFile=wslPath(workerPath);
  async function identity(){
    const frames=await bridge((request:any)=>{request({v:2,op:'inspect',targetId:'otto'});},{timeoutMs:60000});
    const who=frames.find(f=>f?.type==='identity');
    if(!who||who.profileId!==profile.home||!ID.test(who.instanceId??'')||!(who.authorityEpoch>0))throw Error('Hermes identity changed');
    return who;
  }
  function bridge(onStart:any,{timeoutMs}:{timeoutMs:number},onFrame?:(f:any,send:(o:object)=>void)=>void){
    return new Promise<any[]>((resolve,reject)=>{
      const env={...process.env,OTTO_HERMES_HOME:profile.home,OTTO_HERMES_SOURCE:profile.source,OTTO_HERMES_PYTHON:profile.python};
      const args=['--distribution',profile.distro,...(profile.user?['--user',profile.user]:[]),'--exec','/usr/bin/env',`OTTO_HERMES_HOME=${profile.home}`,`OTTO_HERMES_SOURCE=${profile.source}`,`OTTO_HERMES_PYTHON=${profile.python}`,profile.python,'-u','-B',workerFile];
      lastDetail='';const child=spawn('C:\\Windows\\System32\\wsl.exe',args,{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
      const frames:any[]=[];let out='';let done=false;
      const finish=(err?:Error)=>{if(err&&errText)(err as any).detail=errText.split('\n').filter(l=>l.trim()).slice(-3).join(' | ');if(done)return;done=true;clearTimeout(timer);child.kill();err?reject(err):resolve(frames);};
      const timer=setTimeout(()=>finish(Object.assign(Error('Hermes push timeout'),{code:'TIMEOUT'})),timeoutMs);
      const send=(o:object)=>{if(!done)child.stdin.write(JSON.stringify(o)+'\n');};
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',c=>{out+=c;let i;while((i=out.indexOf('\n'))>=0){const line=out.slice(0,i);out=out.slice(i+1);if(!line.trim())continue;let f;try{f=JSON.parse(line);}catch{continue;}
        frames.push(f);if(f?.type==='error')return finish(Object.assign(Error('Hermes refused'),{code:f.code}));
        if(onFrame)onFrame(f,send);
        if(f?.type==='status'&&['succeeded','failed','stopped'].includes(f.state))child.stdin.end();
      }});
      let errText='';child.stderr.setEncoding('utf8');child.stderr.on('data',c=>{errText=(errText+c).slice(-6000);lastDetail=errText;});child.on('error',e=>finish(e));
      child.on('close',()=>{if(!done){done=true;clearTimeout(timer);resolve(frames);}});
      child.stdin.on('error',()=>{});
      
      onStart(send);
    });
  }
  async function exec(text:string){
    const who=await identity();
    const sessionKey=sha(`otto-push:${profile.home}:${randomUUID()}`),turnId='nt-'+randomUUID(),runId='nr-'+randomUUID();
    const base={targetId:'otto',sessionKey,turnId,runId,anchorHash:sha(sessionKey),bindingHash:sha(turnId),inputSha256:sha(text),expected:{instanceId:who.instanceId,authorityEpoch:who.authorityEpoch},nativeSessionId:null};
    let submitted=false;const frames=await bridge((send:any)=>send({v:2,op:'turn',...base,text,consent:{originalContext:true,originalAutomation:true,originalModelRouting:true,originalPermissions:true},limits:{maxIterations:8,runBudget:600}}),
      {timeoutMs:900000},(f,send)=>{if(f.type==='status'&&f.code==='SESSION_READY_AWAITING_SUBMIT'&&!f.submitAttempted&&!submitted){submitted=true;send({v:2,op:'submit',runId});}});
    const final=frames.filter(f=>f?.type==='status').at(-1);
    if(!final||final.state!=='succeeded'||typeof final.resultText!=='string'||!final.resultText.trim())throw Object.assign(Error('Hermes turn not completed'),{code:final?.code??'UNKNOWN',detail:lastDetail});
    return final.resultText.trim();
  }
  return {profile,exec,probe:async()=>{const who=await identity();return {profileId:who.profileId,instanceId:who.instanceId,authorityEpoch:who.authorityEpoch};}};
}
