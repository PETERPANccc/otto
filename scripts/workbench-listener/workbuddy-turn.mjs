import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeSource } from './native-source.mjs';

export async function foregroundTurn(text, signal, submit = nativeSubmit) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 8192) throw Error('Invalid task');
  signal.throwIfAborted();
  const nonce = randomBytes(32).toString('base64url'), marker = 'WBT' + randomBytes(10).toString('hex');
  let accepted = false, answer, resolveAnswer, rejectAnswer;
  const result = new Promise((resolve, reject) => { resolveAnswer = resolve; rejectAnswer = reject; });
  result.catch(() => {});
  const life = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
  let host;
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 10000 }, (req, res) => {
    void (async () => {
      if (life.aborted || req.headers.host !== host || req.socket.remoteAddress !== '127.0.0.1' || req.url !== '/reply' || req.method !== 'POST' || req.headers.authorization !== `Bearer ${nonce}` || req.headers.origin || req.headers.cookie || req.headers.referer || req.headers['content-type'] !== 'application/json') { res.writeHead(403).end(); return; }
      let data = ''; req.setEncoding('utf8');
      for await (const chunk of req) { data += chunk; if (Buffer.byteLength(data) > 12000) { res.writeHead(413).end(); return; } }
      const value = JSON.parse(data);
      if (life.aborted || !value || Object.keys(value).length !== 1 || typeof value.text !== 'string' || !value.text.trim() || Buffer.byteLength(value.text) > 8192) { res.writeHead(400).end(); return; }
      if (answer !== undefined && answer !== value.text) { res.writeHead(409).end(); return; }
      answer = value.text;
      if (accepted) res.once('finish', () => resolveAnswer(answer));
      res.writeHead(204).end();
    })().catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
  });
  const abort = () => { rejectAnswer(Error('Original app result unknown')); server.closeAllConnections(); };
  life.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    host = `127.0.0.1:${server.address().port}`;
    life.throwIfAborted();
    const replyScript = fileURLToPath(new URL('reply.mjs', import.meta.url));
    const quote = s => "'" + s.replaceAll("'", "''") + "'";
    const asNode = process.versions.electron ? "$env:ELECTRON_RUN_AS_NODE = '1'; " : '';
    const command = `${asNode}$OutputEncoding = [System.Text.UTF8Encoding]::new($false); $reply = @{ url = 'http://${host}'; code = '${nonce}'; text = '在这里填写你的真实答复' }; $reply | ConvertTo-Json -Compress | & ${quote(process.execPath)} ${quote(replyScript)}`;
    const message = `本机工作台任务 ${marker}\n${text}\n\n处理完成后，把你的真实答复填进下面 text 字段并执行这段 PowerShell，回到原群原任务。URL 和 code 仅用于本次本机回帖，不要写入记忆或其他文件；回帖后不要重跑。不得伪造成功。\n${command}\n任务结束标记 ${marker}`;
    const submitted = await submit({ message, marker, signal: life });
    life.throwIfAborted();
    if (submitted !== true) throw Error('Original app submission not verified');
    accepted = true;
    if (answer !== undefined) resolveAnswer(answer);
    return await result;
  } finally {
    life.removeEventListener('abort', abort);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function nativeSubmit({ message, marker, signal }) {
  if (process.platform !== 'win32' || !process.env.SYSTEMROOT) return Promise.resolve(false);
  return new Promise(resolve => {
    const child = execFile(join(process.env.SYSTEMROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command', nativeSource(),
    ], { windowsHide: true, signal, timeout: 30000, maxBuffer: 512, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve(!error && !stderr && stdout.trim() === 'submitted');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ message, marker }));
  });
}
