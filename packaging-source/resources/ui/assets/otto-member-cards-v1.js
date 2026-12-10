import {r as React, j as jsx} from './vendor-react-DQsF4KPt.js';
const channels = new Map([
  ['otto-hermes', ['hermes','Hermes','/api/otto-hermes']],
  ['workbench-native', ['workbuddy','WorkBuddy','/api/workbench-native']],
  ['otto-aily', ['aily','Aily','/api/otto-aily']]
]);
export function isOttoChannel(id){return channels.has(id);}
export function describePairing(channel, data){
  if (!data || data.platform !== channel) throw Error('invalid status');
  let paired;
  if (channel === 'hermes' && data.configured === true) return ['已配置 · 回帖待验', false];
  if (channel === 'hermes') paired = data.configured;
  else if(channel === 'workbuddy') {
    paired = data.paired;
    if (data.pullConfigured === true) return ['已配对 · 主动查收（计划待确认）', false];
    if (paired === true) return [data.transportActive === true ? '后台接收组件在线 · 回帖待验' : data.transportActive === false ? '已配对 · 后台接收组件离线' : '已配对 · 接收状态未知', false];
  }
  else if (channel === 'aily' && typeof data.mailboxReady === 'boolean') {
    if(!data.mailboxReady) return ['收件箱未就绪 · 配对状态未知',false];
    if(typeof data.paired === 'undefined') return ['收件箱就绪 · 配对未确认',false];
    paired = data.paired;
  }
  if (typeof paired !== 'boolean') throw Error('invalid status');
  return paired ? ['已配对',true] : ['未连接',false];
}
export function OttoMemberCard({instance}) {
  const [channel, name, endpoint] = channels.get(instance.instanceId);
  const [state,setState] = React.useState(['正在读取配对状态…',false]);
  React.useEffect(()=>{
    let alive=true, pending=false, ac;
    async function refresh(){
      if(!alive||pending||document.hidden)return;
      pending=true; ac=new AbortController(); const timer=setTimeout(()=>ac.abort(),6500);
      try {
        const resp=await fetch(endpoint,{mode:'same-origin',credentials:'same-origin',referrerPolicy:'same-origin',cache:'no-store',signal:ac.signal});
        if(!resp.ok)throw Error('status unavailable');
        const next=describePairing(channel,await resp.json());
        if(alive)setState(next);
      }catch { if(alive)setState(['状态读取失败 · 配对未知',false]); }
      finally {clearTimeout(timer);pending=false;}
    }
    refresh(); const interval=setInterval(refresh,15000);
    window.addEventListener('pageshow',refresh);document.addEventListener('visibilitychange',refresh);
    return ()=>{alive=false;ac?.abort();clearInterval(interval);window.removeEventListener('pageshow',refresh);document.removeEventListener('visibilitychange',refresh);};
  },[channel,endpoint]);
  return jsx.jsxs('div',{'data-simple-engine':instance.instanceId,'data-otto-member':channel,className:'flex min-h-16 items-center gap-3 px-4 py-3',children:[
    jsx.jsx('span',{'aria-hidden':true,className:'text-[14px] font-medium text-ink-secondary',children:name[0]}),
    jsx.jsxs('div',{className:'flex min-w-0 flex-1 flex-col gap-0.5',children:[jsx.jsx('span',{className:'text-[14px] leading-5 text-ink',children:name}),jsx.jsx('span',{role:'status',className:state[1]?'text-[13px] text-success':'text-[13px] text-ink-secondary',children:state[0]})]}),
    jsx.jsx('button',{type:'button',className:'ui-button ml-3 shrink-0',onClick:()=>window.location.assign('/otto-connect.html?channel='+channel+'&from=ai'),children:'打开连接 · '+name})
  ]});
}
