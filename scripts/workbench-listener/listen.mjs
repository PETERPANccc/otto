import { checkRuntime, listenerPort, runListener } from './client.mjs';
import { readPairingCode } from './input.mjs';

const usage = 'Usage: node scripts/workbench-listener/listen.mjs --url http://127.0.0.1:PORT\nUse the dedicated listener URL, not the workbench UI port. Enter only the one-time listener code at the hidden prompt or via a private stdin pipe. Ctrl+C stops listening.\n';
const labels = {
  paired: 'Paired. Verifying listener connection.\n',
  connected: 'Listener connected. WorkBuddy is not ready. No business messages are accepted.\n',
  disconnected: 'Listener disconnected.\n',
};

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage);
    return 0;
  }
  if (args.length !== 2 || args[0] !== '--url') {
    process.stderr.write(usage);
    return 2;
  }
  const stop = new AbortController();
  const cancel = () => stop.abort();
  try {
    checkRuntime();
    listenerPort(args[1]);
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    let code = await readPairingCode(process.stdin, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]),
      prompt: () => process.stderr.write('One-time listener code (hidden), then Enter:\n'),
    });
    const run = runListener({ url: args[1], code, signal: stop.signal, onState: state => process.stderr.write(labels[state]) });
    code = null;
    await run;
    return 0;
  } catch {
    if (stop.signal.aborted) return 0;
    process.stderr.write('Listener did not complete. Check the dedicated URL, fresh listener code, Node 24+ runtime without debug tracing, and local host status.\n');
    return 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    process.stdin.pause();
  }
}

process.exitCode = await main(process.argv.slice(2));
