import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function read(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw e; }
}
export function localBinding(data: string, local: string) {
  const root = join(local, 'OTTO', 'paired-receivers');
  const key = join(root, hash(realpathSync.native(data)) + '.key');
  const record = join(data, 'workbench-receiver-binding.json');
  const proof = (id: string, secret: string) => hash(`workbuddy:${id}:${secret}`);
  function matches(id: string) {
    const saved = read(record); if (!saved) return false;
    const secret = read(key); return /^[a-f0-9]{64}$/.test(secret) && saved === proof(id, secret);
  }
  function generation(id: string) {
    const saved = read(record), secret = read(key);
    return /^[a-f0-9]{64}$/.test(secret) && saved === proof(id, secret) ? saved : undefined;
  }
  return { matches, generation, confirm(id: string) {
    if (matches(id)) return;
    const secret = randomBytes(32).toString('hex'); mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileAtomic(key, secret, { mode: 0o600 }); writeFileAtomic(record, proof(id, secret), { mode: 0o600 });
  }, forget() { writeFileAtomic(record, '', { mode: 0o600 }); } };
}
