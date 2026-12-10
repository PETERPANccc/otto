import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkRuntime, listenerPort } from './client.mjs';

export function pairingInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 ||
      typeof value.code !== 'string' || !/^wbpair_[\w-]{22}$/.test(value.code) || typeof value.memberId !== 'string' || !/^[\w-]{8,128}$/.test(value.memberId)) throw Error('Invalid local pairing');
  listenerPort(value.url);
  return value;
}
export async function readInput(stream) {
  let text = '';
  for await (const chunk of stream) { text += chunk.toString('utf8'); if (Buffer.byteLength(text) > 4096) throw Error('Input too large'); }
  return pairingInput(JSON.parse(text.replace(/^\uFEFF/, '')));
}
async function main() {
  checkRuntime();
  if (process.platform !== 'win32' || process.argv.length !== 2) throw Error('Windows local pairing only');
  const value = await readInput(process.stdin);
  const receiver = spawn(process.execPath, [fileURLToPath(new URL('receiver.mjs', import.meta.url))], {
    detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
    env: Object.fromEntries(['SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'LANG', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ELECTRON_RUN_AS_NODE'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
  });
  let connected = false;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Receiver handshake expired')), 12000);
      const finish = fn => value => { clearTimeout(timer); fn(value); };
      receiver.once('error', finish(reject));
      receiver.once('exit', finish(() => reject(Error('Receiver exited before pairing'))));
      receiver.once('message', finish(m => m?.state === 'connected' && m?.memberId === value.memberId ? resolve() : reject(Error('Receiver pairing failed'))));
      receiver.stdin.on('error', () => {});
      receiver.stdin.end(JSON.stringify(value));
    });
    connected = true;
    if (receiver.connected) receiver.disconnect();
    receiver.unref();
    console.log('本机接收组件已配对并连接；原 WorkBuddy 接单尚待群任务验证。');
  } finally { if (!connected) { receiver.kill(); } }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main(); } catch { console.error('接入未完成。请回工作台重新复制消息；不要反复执行旧码。'); process.exitCode = 1; }
}
