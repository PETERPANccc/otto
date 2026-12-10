import { request } from 'node:http';
import { checkRuntime, listenerPort } from './client.mjs';

const idPattern = /^wbd_[A-Za-z0-9_-]{22}$/;
const isText = text => typeof text === 'string' && !!text.trim() && Buffer.byteLength(text) <= 8192;
const invalid = () => new Error('Invalid listener inbox request or response.');
const refused = () => new Error('Listener inbox unavailable.');

async function call({ url, token, signal }, reply) {
  checkRuntime();
  const port = listenerPort(url);
  if (typeof token !== 'string' || !/^omb_listener_[A-Za-z0-9_-]{43}$/.test(token) || (signal !== undefined && !(signal instanceof AbortSignal))) throw invalid();
  const timeout = AbortSignal.timeout(reply ? 5000 : 20_000);
  const bounded = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const headers = { accept: 'application/json', 'accept-encoding': 'identity', authorization: `Bearer ${token}`, connection: 'close' };
  const body = reply && JSON.stringify(reply);
  if (body) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(body); }
  try {
    const res = await new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, agent: false, path: '/listener/v1/' + (reply ? 'reply' : 'inbox'), method: reply ? 'POST' : 'GET', headers, maxHeaderSize: 8192, signal: bounded }, resolve);
      req.once('error', reject);
      req.once('close', () => reject(refused()));
      req.end(body);
    });
    try {
      if (res.statusCode === 204) return null;
      if (reply || res.statusCode !== 200 || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(res.headers['content-type'] ?? '') || (res.headers['content-encoding'] ?? 'identity') !== 'identity') throw invalid();
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > 50_176) throw invalid();
        chunks.push(chunk);
      }
      const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'deliveryId') || typeof payload.deliveryId !== 'string' || !idPattern.test(payload.deliveryId) || !Object.hasOwn(payload, 'text') || !isText(payload.text)) throw invalid();
      return { deliveryId: payload.deliveryId, text: payload.text };
    } finally { res.destroy(); }
  } catch { throw refused(); }
}

/** One bounded poll on an already handshaken binding. No CLI, retry, persistent credentials or automatic consumer. */
export async function pollInbox({ url, token, signal }) { return call({ url, token, signal }); }

export async function replyInbox({ url, token, deliveryId, text, signal }) {
  if (typeof deliveryId !== 'string' || !idPattern.test(deliveryId) || !isText(text)) throw invalid();
  await call({ url, token, signal }, { deliveryId, text });
}

export async function failInbox({ url, token, deliveryId, problem, signal }) {
  if (!idPattern.test(deliveryId) || !['confirmed-not-started', 'not-ready', 'runtime-not-found', 'unknown'].includes(problem)) throw invalid();
  await call({ url, token, signal }, { deliveryId, problem });
}
