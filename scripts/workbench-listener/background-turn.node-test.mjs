import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { backgroundTurn, checkLocalHelper, localWorkBuddyFetch } from './background-turn.mjs';

const active = () => new AbortController().signal;
const directory = async () => process.cwd();
const turn = (run, signal = active()) => backgroundTurn('只做本机回复测试', signal, {run, directory, env: {SYSTEMROOT: 'known', PACHAT_TOKEN:'do-not-pass', PACHAT_URL:'https://example.invalid', CODEBUDDY_AUTH_TOKEN:'do-not-pass'}});

test('only the local helper subcommand gets the prompt, and each turn has a separate session', async () => {
  const ids = new Set();
  const run = async (args, io) => {
    assert.equal(args[0], 'workbuddy-run');
    assert.deepEqual(args.filter(a => a.startsWith('--')), ['--session','--cwd','--token-file']);
    assert.match(args[2], /^[0-9a-f-]{36}$/);
    assert.ok(!ids.has(args[2]));
    ids.add(args[2]);
    assert.equal(io.stdin, '只做本机回复测试');
    assert.deepEqual(io.env, {SYSTEMROOT:'known'});
    assert.throws(() => io.fetch('https://pachat.ai/api/v1/inbox'), /not used/);
    io.stderr('not shown to user');
    io.stdout(JSON.stringify({session: args[2], stop:'end_turn', result:'回原消息'}));
    return 0;
  };
  assert.equal(await turn(run), '回原消息');
  assert.equal(await turn(run), '回原消息');
});

test('bad endpoints are refused and the loopback session cannot redirect', async () => {
  for (const url of ['https://pachat.ai/api/v1/acp','http://localhost:43111/api/v1/acp','http://127.0.0.1:43111/other','http://user@127.0.0.1:43111/api/v1/acp', 'http://127.0.0.1:43111/api/v1/acp?q=1']) {
    assert.throws(() => localWorkBuddyFetch(url, {}, () => assert.fail()), /Unexpected/);
  }
  assert.deepEqual(await localWorkBuddyFetch('http://127.0.0.1:43111/api/v1/acp/connect', {redirect:'follow'}, async (url, options) => ({url, redirect:options.redirect})), {url:'http://127.0.0.1:43111/api/v1/acp/connect',redirect:'error'});
});

test('changed helper is refused before any import', async () => {
  const path = fileURLToPath(import.meta.url);
  await assert.rejects(() => checkLocalHelper(path, '0'.repeat(64)), /Unrecognized/);
  const content = await checkLocalHelper(path, createHash('sha256').update(await import('node:fs/promises').then(fs => fs.readFile(path))).digest('hex'));
  assert.ok(content.length > 0);
});

test('stopped, malformed, oversize and wrong-session results are never replies or retries', async () => {
  for (const item of ['stopped','invalid','oversize','wrong-session','nonzero']) {
    let tries = 0;
    await assert.rejects(() => turn(async (args, io) => {
      tries++;
      if (item === 'invalid') io.stdout('{');
      else io.stdout(JSON.stringify({session: item==='wrong-session'?'another-one':args[2], stop:item==='stopped'?'cancelled':'end_turn', result:item==='oversize'?'x'.repeat(66000):'正文'}));
      return item==='nonzero'?1:0;
    }));
    assert.equal(tries, 1);
  }
});

test('only the pinned helper exit 3 before any output may be retried, never wording alone', async () => {
  for (const [code, output, problem] of [[3,'','confirmed-not-started'],[1,'','unknown'],[6,'','unknown'],[3,'partial','unknown']]) {
    await assert.rejects(() => turn(async (_args, io) => { io.stderr('WorkBuddy is open but not ready'); if (output) io.stdout(output); return code; }), {problem});
  }
  await assert.rejects(() => turn(async () => 3), {problem:'unknown'});
});

test('cancellation before or during the turn never returns a late answer', async () => {
  const early = new AbortController(); early.abort();
  await assert.rejects(() => turn(() => assert.fail(), early.signal), {name:'AbortError'});
  const pending = new AbortController();
  await assert.rejects(() => turn(async (args, io) => {
    pending.abort();
    io.stdout(JSON.stringify({session:args[2], stop:'end_turn', result:'too late'}));
    return 0;
  }, pending.signal), {name:'AbortError'});
});
