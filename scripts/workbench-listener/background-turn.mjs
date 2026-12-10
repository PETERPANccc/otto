import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// A marker permits checking out one item, not declaring a session ready. The helper still verifies the live service.
export async function publishedDesktop({ home = homedir(), temp = tmpdir(), stat = lstat } = {}) {
  for (const edition of ['.workbuddy', '.workbuddy-ai']) {
    const scope = createHash('sha1').update(join(home, edition)).digest('hex').slice(0, 12);
    try { if ((await stat(join(temp, 'wb', scope, 'sidecar.pid'))).isFile()) return true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return false;
}

export async function pollWhenPublished(cap, { published = publishedDesktop, pause = signal => delay(2500, undefined, {signal}) } = {}) {
  for (;;) {
    cap.signal.throwIfAborted();
    const available = await published();
    cap.signal.throwIfAborted();
    if (available) return cap.poll();
    await pause(cap.signal);
  }
}

const helperSha256 = '16908992106d922e6d9e2018502833ee80e8d959f533c622a231b11af89c976b';
const runtimeKeys = ['SYSTEMROOT', 'SystemDrive', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
const versionedCliSha256 = '94e1ff12ec554aa1a739abd9a2c92f269ce2f61be5dc6cfad59999b7aa857853';
export async function versionedWorkBuddyResources(localAppData) {
  if (!localAppData) return undefined;
  const resources = join(localAppData, 'Programs', 'WorkBuddy', 'versions', '5.12.3', 'resources');
  try { await checkLocalHelper(join(resources, 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'), versionedCliSha256); return resources; }
  catch { return undefined; }
}

const noPachat = () => { throw Error('Pachat service is not used by this transport'); };

export function localWorkBuddyFetch(url, options, call = fetch) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || target.username || target.password || target.search || target.hash || !['/api/v1/acp', '/api/v1/acp/connect'].includes(target.pathname)) throw Error('Unexpected WorkBuddy endpoint');
  return call(target.href, { ...options, redirect: 'error' });
}

export async function checkLocalHelper(path, expected = helperSha256) {
  const stat = await lstat(path), bound = 512 * 1024;
  if (!stat.isFile() || stat.size > bound) throw Error('Unrecognized WorkBuddy helper');
  const bytes = await readFile(path);
  if (bytes.length > bound || createHash('sha256').update(bytes).digest('hex') !== expected) throw Error('Unrecognized WorkBuddy helper');
  return bytes;
}

async function loadCheckedModule(path) {
  const source = await checkLocalHelper(path);
  const target = pathToFileURL(path);
  target.searchParams.set('otto-verified', randomUUID());
  // Execute the bytes that were checked; the helper's file URL is required by its module initialization.
  const hook = registerHooks({load(url, context, next) {
    return url === target.href ? {format: 'module', source: source.toString('utf8'), shortCircuit: true} : next(url, context);
  }});
  try {
    const helper = await import(target.href);
    if (helper.VERSION !== '1.52.0' || typeof helper.run !== 'function' || typeof helper.findWorkBuddy !== 'function') throw Error('Unrecognized WorkBuddy helper');
    return helper;
  } finally { hook.deregister(); }
}

export async function loadLocalHelper(path) { return (await loadCheckedModule(path)).run; }
let helper;
function installed(env) {
  if (process.platform !== 'win32') throw Error('WorkBuddy desktop mode requires Windows');
  return helper ??= loadCheckedModule(join(env.USERPROFILE || homedir(), '.pachat', 'pachat.mjs'));
}
async function runInstalled(args, io) { return (await installed(io.env)).run(args, io); }
const unavailable = problem => Object.assign(Error('WorkBuddy did not confirm the background turn'), {problem});
async function locateInstalled(env) {
  const api = await installed(env);
  try { await api.findWorkBuddy({env}); }
  catch (error) {
    if (error?.exit === 3) throw unavailable('confirmed-not-started');
    if (error?.exit === 5) throw unavailable('runtime-not-found');
    throw unavailable('unknown');
  }
}

export async function backgroundTurn(text, signal, { run = runInstalled, locate = run === runInstalled ? locateInstalled : undefined, directory = () => mkdtemp(join(tmpdir(), 'otto-workbuddy-')), env = process.env } = {}) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 8192) throw Error('Invalid WorkBuddy message');
  const life = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
  life.throwIfAborted();
  const session = randomUUID(), runtime = Object.fromEntries(runtimeKeys.filter(key => env[key]).map(key => [key, env[key]]));
  const resources = await versionedWorkBuddyResources(runtime.LOCALAPPDATA);
  if (resources) { runtime.WORKBUDDY_RESOURCES_PATH = resources; runtime.WORKBUDDY_DATA_FOLDER_NAME = '.workbuddy'; }
  life.throwIfAborted();
  if (locate) await locate(runtime);
  life.throwIfAborted();
  const cwd = await directory();
  life.throwIfAborted();
  let output = '', invalid = false, problem = 'unknown';
  const code = await run(['workbuddy-run', '--session', session, '--cwd', cwd, '--token-file', join(cwd, 'unused-pachat-token')], {
    cwd, env: runtime, stdin: text, signal: life, fetch: noPachat, workbuddyFetch: localWorkBuddyFetch,
    stdout: chunk => {
      if (typeof chunk !== 'string' || Buffer.byteLength(output) + Buffer.byteLength(chunk) > 65536) invalid = true;
      else if (!invalid) output += chunk;
    },
    stderr: line => {
      if (/^WorkBuddy is open but not ready|^WorkBuddy (?:isn't|is not) open/i.test(line)) problem = 'not-ready';
      else if (/command-line program inside the app wasn't found|No WorkBuddy was found/i.test(line)) problem = 'runtime-not-found';
    },
  });
  life.throwIfAborted();
  if (code !== 0 || invalid) {
    if (!invalid && !output && code === 3 && problem === 'not-ready') throw unavailable('confirmed-not-started');
    throw unavailable(code === 5 && problem === 'runtime-not-found' ? problem : 'unknown');
  }
  const response = JSON.parse(output);
  if (response?.session !== session || response?.stop !== 'end_turn' || typeof response?.result !== 'string' || !response.result.trim() || Buffer.byteLength(response.result) > 8192) throw Error('WorkBuddy did not confirm the background reply');
  return response.result.trim();
}
