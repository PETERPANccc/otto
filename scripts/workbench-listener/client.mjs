import { request } from 'node:http';
import { performance } from 'node:perf_hooks';

const host = '127.0.0.1';
const handshakeMs = 5000;
const frameMs = 25000;
const codeFormat = /^wbpair_[A-Za-z0-9_-]{22}$/;
const tokenFormat = /^omb_listener_[A-Za-z0-9_-]{43}$/;
const nonceFormat = /^[A-Za-z0-9_-]{22}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const failures = {
  input: 'Use a listener pairing code and an explicit local workbench URL.',
  setup: 'Use Node 24+ without debug tracing.',
  refused: 'The workbench refused this listener request.',
  protocol: 'The workbench returned an invalid listener response.',
  timeout: 'The listener deadline expired.',
  transport: 'The local listener connection failed.',
  consumer: 'The inbox consumer did not complete.',
  inbox: 'The inbox operation is not available.',
};
class ListenerError extends Error {
  constructor(kind) { super(failures[kind]); }
}

export function listenerPort(url) {
  const match = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url);
  const port = match && Number(match[1]);
  if (!port || port > 65535 || port === 80 || url !== `http://${host}:${port}`) throw new ListenerError('input');
  return port;
}

export function checkRuntime() {
  const major = Number(process.versions.node.split('.')[0]);
  const electronRuntime = Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE === '1';
  if (major < 24 && !(electronRuntime && major >= 22)) throw new ListenerError('setup');
  if (process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE) throw new ListenerError('setup');
}

function shape(obj, keys) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
}
function expect(valid) { if (!valid) throw new ListenerError('protocol'); }
function parseJson(content) {
  try { return JSON.parse(content); } catch { throw new ListenerError('protocol'); }
}
function decode(bytes) {
  try { return utf8.decode(bytes); } catch { throw new ListenerError('protocol'); }
}
function response(port, path, { signal, body, token, accept }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const headers = { accept, 'accept-encoding': 'identity', connection: 'close' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(body);
    }
    // Never delegate endpoint selection, proxy discovery, redirects or cookies to a browser/global dispatcher.
    const req = request({ hostname: host, port, method: body ? 'POST' : 'GET', path, agent: false, headers, maxHeaderSize: 8192, signal }, resolve);
    req.on('error', reject);
    req.once('close', () => reject(new ListenerError('transport')));
    req.end(body);
  });
}
function status(res, expected) {
  if (res.statusCode !== expected) throw new ListenerError('refused');
}
function media(res, type) {
  const parts = String(res.headers['content-type']).toLowerCase().split(';').map(part => part.trim());
  expect(parts[0] === type && (parts.length === 1 || (parts.length === 2 && parts[1] === 'charset=utf-8')));
  expect(!res.headers['content-encoding'] || res.headers['content-encoding'] === 'identity');
}
async function exchange(port, code, expectedPlatform, signal) {
  const res = await response(port, '/listener/v1/exchange', { signal, body: JSON.stringify({ code }), accept: 'application/json' });
  try {
    status(res, 200);
    media(res, 'application/json');
    const payload = Buffer.alloc(4096);
    let used = 0;
    expect(Number(res.headers['content-length'] || 0) <= payload.length);
    try {
      for await (const chunk of res) {
        expect(used + chunk.length <= payload.length);
        used += chunk.copy(payload, used);
      }
      const dto = parseJson(decode(payload.subarray(0, used)));
      expect(shape(dto, ['token', 'memberId', 'platform']) && dto.platform === expectedPlatform &&
        typeof dto.memberId === 'string' && dto.memberId.length > 0 && Buffer.byteLength(dto.memberId) <= 256 &&
        typeof dto.token === 'string' && tokenFormat.test(dto.token));
      return dto;
    } finally { payload.fill(0); }
  } finally { res.destroy(); }
}
async function ack(port, token, nonce, signal) {
  const res = await response(port, '/listener/v1/ack', { signal, token, body: JSON.stringify({ nonce }), accept: '*/*' });
  try {
    status(res, 204);
    expect(!res.headers['transfer-encoding'] && Number(res.headers['content-length'] || 0) === 0);
  } finally { res.destroy(); }
}

async function* frames(stream) {
  const buffer = Buffer.alloc(2048);
  let used = 0, line = 0, total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    expect(total <= 1024 * 1024);
    for (const byte of chunk) {
      expect(used < buffer.length);
      buffer[used++] = byte;
      if (byte !== 10) continue;
      if (used - line === 1 || (used - line === 2 && buffer[line] === 13)) {
        const match = /^event: (challenge|active)\r?\ndata: ([^\r\n]+)\r?\n\r?\n$/.exec(decode(buffer.subarray(0, used)));
        expect(match);
        yield { type: match[1], data: parseJson(match[2]) };
        used = 0;
      }
      line = used;
    }
  }
  expect(used === 0);
}

function startConsumer(url, token, consume, settle) {
  const stop = new AbortController();
  let busy = false, delivery = null;
  function guard() { if (stop.signal.aborted) throw new ListenerError('inbox'); }
  function operation(fn) {
    const promise = (async () => {
      guard();
      if (busy) throw new ListenerError('inbox');
      busy = true;
      try {
        const result = await fn();
        guard();
        return result;
      } catch { throw new ListenerError('inbox'); }
      finally { busy = false; }
    })();
    // A detached caller must not turn a revoked request into an unhandled rejection.
    promise.catch(() => {});
    return promise;
  }
  async function run() {
    const { pollInbox, replyInbox, failInbox } = await import('./inbox.mjs');
    guard();
    await consume(Object.freeze({
      signal: AbortSignal.any([stop.signal]),
      poll: () => operation(async () => {
        if (delivery !== null) throw new ListenerError('inbox');
        const item = await pollInbox({ url, token, signal: stop.signal });
        guard();
        if (item === null) return null;
        delivery = item.deliveryId;
        return { deliveryId: delivery, text: item.text };
      }),
      reply: (deliveryId, text) => operation(async () => {
        if (delivery === null || deliveryId !== delivery) throw new ListenerError('inbox');
        await replyInbox({ url, token, deliveryId, text, signal: stop.signal });
        guard();
        delivery = null;
      }),
      fail: (deliveryId, problem) => operation(async () => {
        if (delivery === null || deliveryId !== delivery) throw new ListenerError('inbox');
        await failInbox({ url, token, deliveryId, problem, signal: stop.signal });
        guard();
        delivery = null;
      }),
    }));
    settle?.(!busy);
  }
  run().catch(() => settle?.(false));
  return () => {
    settle = null;
    token = null;
    delivery = null;
    stop.abort();
  };
}

/** Consume one listener code and hold one foreground connection. Only fixed state labels leave the client. */
export function runListener(options) { return session(options); }

/** Scope one opt-in consumer to a verified, still-connected member; no token is exposed to it. */
export async function runInboxListener({ url, code, signal, onState, consume, expectedPlatform = 'workbuddy', expectedMemberId }) {
  if (typeof consume !== 'function') throw new ListenerError('consumer');
  if (!['workbuddy', 'doubao', 'chatgpt', 'hermes'].includes(expectedPlatform)) throw new ListenerError('input');
  try { return await session({ url, code, signal, onState }, consume, expectedPlatform, expectedMemberId); }
  catch (error) { throw error instanceof ListenerError ? error : new ListenerError('consumer'); }
}

async function session({ url, code, signal = new AbortController().signal, onState = () => {} }, consume, expectedPlatform = 'workbuddy', expectedMemberId) {
  checkRuntime();
  const port = listenerPort(url);
  if (typeof code !== 'string' || !codeFormat.test(code)) throw new ListenerError('input');
  const deadline = new AbortController();
  const done = new AbortController();
  const life = AbortSignal.any([signal, deadline.signal, done.signal, AbortSignal.timeout(4 * 60 * 60 * 1000)]);
  let timer, stream, revoke, consumed, connected = false;
  const endConsumer = () => revoke?.();
  function arm(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => deadline.abort(), ms);
    timer.unref();
  }
  try {
    arm(handshakeMs);
    const grant = await exchange(port, code, expectedPlatform, life);
    expect(expectedMemberId === undefined || grant.memberId === expectedMemberId);
    code = null;
    life.throwIfAborted();
    onState('paired');
    arm(handshakeMs);
    stream = await response(port, '/listener/v1/events', { signal: life, token: grant.token, accept: 'text/event-stream' });
    status(stream, 200);
    media(stream, 'text/event-stream');
    let lastChallenge = -Infinity;
    const seen = new Set();
    arm(handshakeMs);
    for await (const { type, data } of frames(stream)) {
      life.throwIfAborted();
      if (type === 'challenge') {
        const now = performance.now();
        expect(shape(data, ['nonce']) && typeof data.nonce === 'string' && nonceFormat.test(data.nonce) &&
          !seen.has(data.nonce) && seen.size < 1024 && (connected || lastChallenge === -Infinity) && now - lastChallenge >= 1000);
        seen.add(data.nonce);
        lastChallenge = now;
        arm(handshakeMs);
        await ack(port, grant.token, data.nonce, life);
      } else {
        const readiness = expectedPlatform === 'workbuddy' ? 'workBuddyReady' : 'desktopReady';
        expect(!connected && lastChallenge !== -Infinity && shape(data, ['memberId', 'platform', readiness]) &&
          data.memberId === grant.memberId && data.platform === grant.platform && data[readiness] === false);
        connected = true;
        onState('connected');
        if (consume && !life.aborted && !stream.readableEnded && !stream.destroyed) {
          revoke = startConsumer(url, grant.token, consume, ok => { consumed = ok; done.abort(); });
          life.addEventListener('abort', endConsumer, { once: true });
          stream.once('end', endConsumer);
          stream.once('close', endConsumer);
          stream.once('aborted', endConsumer);
        }
      }
      arm(connected ? frameMs : handshakeMs);
    }
    if (consume) life.throwIfAborted();
    if (!connected) throw new ListenerError('transport');
    return 'closed';
  } catch (error) {
    if (signal.aborted) return 'stopped';
    if (done.signal.aborted) {
      if (consumed) return 'consumed';
      throw new ListenerError('consumer');
    }
    if (life.aborted) throw new ListenerError('timeout');
    if (error instanceof ListenerError) throw error;
    throw new ListenerError('transport');
  } finally {
    clearTimeout(timer);
    endConsumer();
    life.removeEventListener('abort', endConsumer);
    stream?.off('end', endConsumer).off('close', endConsumer).off('aborted', endConsumer);
    stream?.destroy();
    if (connected) onState('disconnected');
  }
}
