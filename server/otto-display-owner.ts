import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {writeFileAtomic} from './atomic.ts';

/** Display aliases are never principals for authorization, message attribution or delivery. */
export function desktopDisplayOwners(data:string){
  const path=join(data,'otto-owner-face-aliases.json'),pattern=/^p_[\w-]{22}$/;
  let ids:Set<string>|undefined;
  return (current:string):ReadonlySet<string>=>{
    if(!pattern.test(current))return new Set();
    if(!ids){let old:string[]=[];try{const list=JSON.parse(readFileSync(path,'utf8'));if(Array.isArray(list))old=list.filter(x=>typeof x==='string'&&pattern.test(x));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return new Set([current]);}ids=new Set(old);}
    if(!ids.has(current)){ids.add(current);writeFileAtomic(path,JSON.stringify([...ids]),{mode:0o600});}
    return ids;
  };
}
