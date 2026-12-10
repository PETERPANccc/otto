import { createHash } from 'node:crypto';
import { prepared } from './message-db.ts';

const retryMs = 5 * 60_000, lifetimeMs = 24 * 60 * 60_000, capacity = 32;
type State = { scope: string; phase: 'waiting' | 'claimed' | 'closed'; due: number; expires: number };

export function waitScope(owner?: string, binding?: string) {
  return owner && binding ? createHash('sha256').update(JSON.stringify([owner,binding])).digest('hex') : undefined;
}

/** Only a receiver-confirmed, never-started delivery may enter this queue. The body stays in its original send receipt. */
export function nativeWaits(now = Date.now) {
  prepared(`CREATE TABLE IF NOT EXISTS workbench_native_wait (key TEXT PRIMARY KEY, scope TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('waiting','claimed','closed')), due INTEGER NOT NULL, expires INTEGER NOT NULL)`).run();
  prepared('CREATE INDEX IF NOT EXISTS workbench_native_due ON workbench_native_wait(phase,due)').run();
  const state = (key: string) => prepared('SELECT scope,phase,due,expires FROM workbench_native_wait WHERE key=?').get(key) as State | undefined;
  return { state, now,
    defer(key: string, scope: string) {
      const at = now(), prior = state(key);
      if (prior) return prepared("UPDATE workbench_native_wait SET phase='waiting',due=? WHERE key=? AND scope=? AND phase='claimed' AND expires>?").run(at+retryMs,key,scope,at).changes === 1;
      return prepared(`INSERT INTO workbench_native_wait(key,scope,phase,due,expires) SELECT ?,?,'waiting',?,? WHERE (SELECT count(*) FROM workbench_native_wait WHERE phase<>'closed')<?`).run(key,scope,at+retryMs,at+lifetimeMs,capacity).changes === 1;
    },
    claim(key: string, scope?: string) {
      if (!state(key)) return true;
      const at = now();
      return !!scope && prepared("UPDATE workbench_native_wait SET phase='claimed' WHERE key=? AND scope=? AND phase='waiting' AND due<=? AND expires>?").run(key,scope,at,at).changes===1;
    },
    due() {
      return prepared(`SELECT w.key,w.scope,w.expires,r.result FROM workbench_native_wait w JOIN command_receipts r ON r.key=w.key AND r.kind='workbench.native.sent' WHERE w.phase='waiting' AND (w.due<=? OR w.expires<=?) ORDER BY w.due,w.key LIMIT 32`).all(now(),now()) as {key:string;scope:string;expires:number;result:string}[];
    },
    close(key: string) { prepared("UPDATE workbench_native_wait SET phase='closed' WHERE key=? AND phase<>'closed'").run(key); },
  };
}
