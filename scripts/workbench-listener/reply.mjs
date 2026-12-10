import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { listenerPort } from './client.mjs';

export async function sendReply(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 || typeof value.code !== 'string' || !/^[\w-]{43}$/.test(value.code) || typeof value.text !== 'string' || !value.text.trim() || Buffer.byteLength(value.text) > 8192) throw Error('Invalid reply');
  const port = listenerPort(value.url), body = JSON.stringify({ text: value.text });
  await new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/reply', method: 'POST', agent: false, signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${value.code}`, 'content-length': Buffer.byteLength(body) } }, res => {
      res.resume();
      if (res.statusCode === 204) resolve(); else reject(Error('Local reply refused'));
    });
    req.once('error', reject); req.end(body);
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    let text = ''; process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) { text += part; if (Buffer.byteLength(text) > 14000) throw Error('Input too large'); }
    await sendReply(JSON.parse(text.replace(/^\uFEFF/, '')));
    console.log('本次答复已交给本机接收组件。');
  } catch { console.error('本次回帖未确认，勿自动重发。'); process.exitCode = 1; }
}
