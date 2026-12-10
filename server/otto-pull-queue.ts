import { randomBytes, createHash } from 'node:crypto';
import { prepared as databaseStatement } from './message-db.ts';
import { commandReceipt } from './commands.ts';
import { inboxText, type WorkbenchInboxItem } from './workbench-inbox.ts';

const keyOf = (i: WorkbenchInboxItem) => JSON.stringify([i.groupId,i.threadId,i.messageId,i.memberId]);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const pullRequestId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
export const pullDeliveryId = (v: unknown): v is string => typeof v === 'string' && /^otp_[A-Za-z0-9_-]{32}$/.test(v);
type Row = { key: string; scope: string; delivery: string; phase: string; request: string | null; expires: number; deadline: number | null; digest: string | null };
type Options = { channel?: 'workbuddy' | 'hermes-lin' | 'hermes' | 'aily'; scope(): string | undefined; canDeliver(i: WorkbenchInboxItem): boolean; postReply(i: WorkbenchInboxItem,text: string): boolean; status(i: WorkbenchInboxItem,state: 'waiting' | 'claimed' | 'replied' | 'unknown' | 'closed'): void; now?: () => number };

/** The queue stores source-receipt references, not a second copy of the message. A claimed task is never reassigned. */
export function ottoPullQueue(options: Options) {
  const now = options.now ?? Date.now;
  if(options.channel && !['workbuddy','hermes','hermes-lin','aily'].includes(options.channel))throw Error('Unsupported OTTO queue');
  const table=options.channel==='aily'?'otto_aily_pull_items':options.channel==='hermes-lin'?'otto_hermes_items':options.channel==='hermes'?'otto_hermes_pull_items':'otto_pull_items';
  const prepared=(sql:string)=>databaseStatement(sql.replaceAll('otto_pull_items',table).replaceAll('otto_pull_request',options.channel==='aily'?'otto_aily_request':options.channel==='hermes-lin'?'otto_hermes_request':'otto_pull_request'));
  prepared(`CREATE TABLE IF NOT EXISTS otto_pull_items (key TEXT PRIMARY KEY,scope TEXT NOT NULL,delivery TEXT NOT NULL UNIQUE,phase TEXT NOT NULL CHECK(phase IN ('waiting','claimed','replied','unknown','closed')),request TEXT,expires INTEGER NOT NULL,deadline INTEGER,digest TEXT)`).run();
  prepared('CREATE UNIQUE INDEX IF NOT EXISTS otto_pull_request ON otto_pull_items(scope,request) WHERE request IS NOT NULL').run();
  const sc=()=>options.scope()??'';
  const find = (key: string) => prepared('SELECT * FROM otto_pull_items WHERE key=? AND scope=?').get(key,sc()) as Row | undefined;
  function item(r: Row) {
    const i = commandReceipt<WorkbenchInboxItem>('workbench.native.sent',r.key)?.result;
    return i && keyOf(i) === r.key ? i : undefined;
  }
  function status(r: Row,state: 'unknown' | 'closed') {
    prepared('UPDATE otto_pull_items SET phase=? WHERE key=? AND phase IN (\'waiting\',\'claimed\')').run(state,r.key);
    const i=item(r); if (i) options.status(i,state);
  }
  function valid(r: Row) {
    const i = item(r);
    return r.scope === options.scope() && !!i && options.canDeliver(i) ? i : undefined;
  }
  function prune() {
    const rows = prepared("SELECT * FROM otto_pull_items WHERE scope=? AND phase IN ('waiting','claimed') LIMIT 33").all(sc()) as Row[];
    for (const r of rows) {
      const receipt=commandReceipt<{text:string}>('workbench.reply',r.key);
      if(receipt && typeof receipt.result.text==='string') {
        prepared("UPDATE otto_pull_items SET phase='replied',digest=? WHERE key=?").run(hash(receipt.result.text),r.key);
        const i=item(r);if(i)options.status(i,'replied');continue;
      }
      if (!valid(r)) status(r,'closed');
      else if (r.phase === 'waiting' && r.expires <= now()) status(r,'closed');
      else if (r.phase === 'claimed' && r.deadline! <= now()) status(r,'unknown');
    }
  }
  function capacity() { prune(); return Number(prepared("SELECT count(*) AS n FROM otto_pull_items WHERE scope=? AND phase IN ('waiting','claimed')").get(sc())!.n) < 32; }
  function state(i: WorkbenchInboxItem) {
    prune(); const r=find(keyOf(i));
    if (!r || !valid(r)) return 'unavailable' as const;
    return r.phase === 'replied' ? 'replied' as const : ['waiting','claimed'].includes(r.phase) ? 'pending' as const : 'unavailable' as const;
  }
  return { state, prune, capacity,
    source(delivery:string) {const r=prepared('SELECT * FROM otto_pull_items WHERE delivery=? AND scope=?').get(delivery,sc()) as Row|undefined;return r?valid(r):undefined;},
    unknown(delivery:string) {const r=prepared("SELECT * FROM otto_pull_items WHERE delivery=? AND scope=? AND phase='claimed'").get(delivery,sc()) as Row|undefined;if(r)status(r,'unknown');},
    abandonClaims() {for(const r of prepared("SELECT * FROM otto_pull_items WHERE scope=? AND phase='claimed'").all(sc()) as Row[])status(r,'unknown');},
    outstanding: () => Number(prepared("SELECT count(*) AS n FROM otto_pull_items WHERE scope=? AND phase IN ('waiting','claimed')").get(sc())!.n),
    contains: (i: WorkbenchInboxItem) => !!find(keyOf(i)),
    enqueue(i: WorkbenchInboxItem) {
      const scope=options.scope(); if (!scope || !options.canDeliver(i)) return false;
      const old=find(keyOf(i)); if (old) return old.scope === scope && ['waiting','claimed','replied'].includes(old.phase);
      if (!capacity()) return false;
      prepared("INSERT INTO otto_pull_items(key,scope,delivery,phase,expires) VALUES(?,?,?,'waiting',?)").run(keyOf(i),scope,'otp_'+randomBytes(24).toString('base64url'),now()+24*3600000);
      options.status(i,'waiting'); return true;
    },
    claim(request: string) {
      if (!pullRequestId(request)) return {status:400};
      prune(); const scope=options.scope(); if (!scope) return {status:403};
      let r=prepared('SELECT * FROM otto_pull_items WHERE scope=? AND request=?').get(scope,request) as Row | undefined;
      if (r) {
        const i=valid(r); if (!i || r.phase !== 'claimed') return {status:409};
        return {status:200,body:{deliveryId:r.delivery,text:i.text,deadline:r.deadline}};
      }
      if (prepared("SELECT 1 FROM otto_pull_items WHERE scope=? AND phase='claimed'").get(scope)) return {status:409};
      r=prepared("SELECT * FROM otto_pull_items WHERE scope=? AND phase='waiting' ORDER BY expires,key LIMIT 1").get(scope) as Row | undefined;
      if (!r) return {status:204};
      const i=valid(r); if (!i) return {status:409};
      const deadline=now()+30*60000;
      if (prepared("UPDATE otto_pull_items SET phase='claimed',request=?,deadline=? WHERE key=? AND phase='waiting'").run(request,deadline,r.key).changes !== 1) return {status:409};
      options.status(i,'claimed');
      return {status:200,body:{deliveryId:r.delivery,text:i.text,deadline}};
    },
    reply(delivery: string,request: string,text: string) {
      if (!pullDeliveryId(delivery) || !pullRequestId(request) || !inboxText(text)) return 400;
      prune(); const r=prepared('SELECT * FROM otto_pull_items WHERE delivery=? AND scope=?').get(delivery,sc()) as Row | undefined;
      if (!r || r.scope !== options.scope() || r.request !== request) return 404;
      const i=valid(r); if (!i) return 404;
      if (r.phase === 'replied') return r.digest === hash(text) ? 204 : 409;
      const receipt=commandReceipt<{text:string}>('workbench.reply',r.key);
      if (r.phase !== 'claimed' && !(r.phase === 'unknown' && receipt)) return 409;
      // A prior commit can survive a lost HTTP response or a process exit before this queue row was updated.
      if (receipt) {
        if (receipt.result.text !== text) return 409;
      } else {
        prepared("UPDATE otto_pull_items SET phase='unknown' WHERE key=? AND phase='claimed'").run(r.key);
        let posted=false;
        try { posted=options.postReply(i,text); } catch {}
        if (!posted) { options.status(i,'unknown'); return 409; }
      }
      prepared("UPDATE otto_pull_items SET phase='replied',digest=? WHERE key=?").run(hash(text),r.key);
      options.status(i,'replied'); return 204;
    },
    release(delivery:string){const r=prepared("SELECT * FROM otto_pull_items WHERE delivery=? AND scope=? AND phase='claimed'").get(delivery,sc()) as Row|undefined;if(!r)return false;prepared("UPDATE otto_pull_items SET phase='waiting',request=NULL,deadline=NULL WHERE key=?").run(r.key);const i=item(r);if(i)options.status(i,'waiting');return true;},
    revoke() {
      for (const r of prepared("SELECT * FROM otto_pull_items WHERE scope=? AND phase IN ('waiting','claimed')").all(sc()) as Row[]) status(r,'closed');
    },
  };
}
