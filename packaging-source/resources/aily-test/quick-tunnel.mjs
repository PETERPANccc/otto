import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFileSync, mkdtempSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const exe=fileURLToPath(new URL('../cloudflared/cloudflared.exe',import.meta.url));
const target=process.argv[2];
if(!process.send||!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(target))throw Error('Invalid mailbox target');
if(createHash('sha256').update(readFileSync(exe)).digest('hex')!=='76b2805253d0d6ffacb092a7acfbee99e7af6917835c0c5410e23f3ef5052da2')throw Error('Unexpected bundled tunnel version');
const dir=mkdtempSync(join(tmpdir(),'otto-aily-tunnel-'));const config=join(dir,'empty.yml');writeFileSync(config,'{}\n',{flag:'wx',mode:0o600});
const env={USERPROFILE:dir,HOME:dir,APPDATA:dir,LOCALAPPDATA:dir,SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:dir,TMP:dir};
const p=spawn(exe,['tunnel','--config',config,'--no-autoupdate','--metrics','127.0.0.1:0','--url',target],{cwd:dir,env,windowsHide:true,shell:false,stdio:['ignore','ignore','pipe']});
let tail='',sent=false;
p.stderr.on('data',buf=>{tail=(tail+buf.toString('utf8')).slice(-8192);const m=tail.match(/https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com(?=[\s|])/i);if(m&&!sent&&process.connected){sent=true;process.send({origin:m[0]});}});
const stop=()=>{if(p.exitCode===null)p.kill();};process.on('disconnect',stop);process.on('message',msg=>{if(msg==='stop')stop();});process.on('SIGTERM',stop);
p.once('error',()=>process.exit(1));p.once('exit',()=>process.exit(0));
