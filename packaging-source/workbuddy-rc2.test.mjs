import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOtto } from './resources/scripts/workbench-listener/otto.mjs';

test('WorkBuddy: local mismatches do not consume an invitation or alter receipts', async t => {
  const local = await mkdtemp(join(tmpdir(), 'otto-wb-rc2-'));
  t.after(() => rm(local, {recursive:true, force:true}));
  const profile = 'a'.repeat(64), channel = 'workbuddy';
  const dir = join(local, 'OTTO', 'otto', channel, profile);
  await mkdir(dir, {recursive:true});
  const receipt = join(dir, 'operation.json');
  await writeFile(receipt, 'null');
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    if (req.url === '/otto/v1/pair') {
      res.end(JSON.stringify({workspaceId:profile,memberId:'sample',token:'otto_'+'x'.repeat(43)}));
    } else { res.writeHead(204).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:'+server.address().port;
  const pairing = {channel,workspaceId:profile,url:origin,code:'ottopair_'+'x'.repeat(32)};
  const run = action => runOtto(action,profile,{local,channel,pairing:action==='setup'?pairing:undefined});
  const endpoint = {version:1,workspaceId:profile,origin};
  const set = value => writeFile(join(dir,'endpoint.json'),JSON.stringify(value));
  await assert.rejects(run('setup'), /OTTO_LOCAL_MISMATCH/);
  for (const wrong of [{version:2},{workspaceId:'b'.repeat(64)},{origin:origin+'0'},{extra:true}]) {
    await set({...endpoint,...wrong});
    await assert.rejects(run('setup'), /OTTO_LOCAL_MISMATCH/);
  }
  await set(endpoint);
  await assert.rejects(run('inbox'), /OTTO_MEMBER_UNAVAILABLE/);
  assert.deepEqual(calls, []);
  assert.equal(await readFile(receipt,'utf8'), 'null');
  assert.equal((await run('setup')).paired,true);
  assert.deepEqual(await run('inbox'),{idle:true});
  assert.deepEqual(calls,['/otto/v1/pair','/otto/v1/claim']);
});
