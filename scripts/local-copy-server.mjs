if (!process.send || !process.connected || process.env.OMB_CLI_OWNER_STDIN !== '1' || process.env.OMB_LOOPBACK_TRUST !== 'service') throw new Error('Launch the local workbench through its launcher');
let ready = false, stopping = false;
function stop() {
  stopping = true;
  if (ready) process.emit('SIGTERM');
}
process.once('disconnect', stop);
process.on('message', m => { if (m?.type === 'local-copy:stop') stop(); });
await import('../server/index.ts');
ready = true;
if (stopping) stop();
