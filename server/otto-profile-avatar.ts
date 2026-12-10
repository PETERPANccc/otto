import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,writeFileSync,mkdirSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';

export function profilePng(root:string):Buffer|undefined {
  try {
    const assets=join(root,'assets'), file=join(assets,'avatar.png');
    for(const p of [root,assets,file])if(lstatSync(p).isSymbolicLink())return;
    if(realpathSync.native(file)!==join(realpathSync.native(root),'assets','avatar.png'))return;
    const st=lstatSync(file);if(!st.isFile()||st.size>2_000_000||st.size<33)return;
    const b=readFileSync(file);if(b.length!==st.size||b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||b.toString('ascii',12,16)!=='IHDR'||![16,20].every(i=>b.readUInt32BE(i)>0&&b.readUInt32BE(i)<=4096))return;
    return b;
  } catch{return;}
}

export function nativeProfilePng(p?:{home:string;distro:string}) {
  if(!p||process.platform!=='win32'||!/^[a-z\d][\w.-]{0,63}$/i.test(p.distro)||!/^\/home\/[\w-]+\/\.hermes(?:\/profiles\/[\w-]+)?$/.test(p.home))return;
  return profilePng(join('\\\\wsl.localhost',p.distro,...p.home.split('/').filter(Boolean)));
}

export function attachFace(data:string,bytes:Buffer){
  const h=createHash('sha256').update(bytes).digest('hex'), name=`${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}.png`;
  const dir=resolve(data,'attachments');mkdirSync(dir,{recursive:true});const file=join(dir,name);
  try{writeFileSync(file,bytes,{flag:'wx',mode:0o600});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||lstatSync(file).isSymbolicLink()||!readFileSync(file).equals(bytes))throw e;}
  return '/api/attachments/'+name;
}
