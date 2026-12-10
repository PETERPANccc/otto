import { runInboxListener } from './client.mjs';
import { readInput } from './connect.mjs';
import { backgroundTurn } from './background-turn.mjs';

const life = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => life.abort());
try {
  const pairing = await readInput(process.stdin);
  await runInboxListener({ ...pairing, expectedMemberId: pairing.memberId, signal: life.signal,
    onState(state) { if (state === 'connected' && process.connected) process.send?.({ state, memberId: pairing.memberId }); },
    async consume(cap) {
      while (!cap.signal.aborted) {
        const item = await cap.poll();
        if (!item) continue;
        let answer;
        try { answer = await backgroundTurn(item.text, cap.signal); }
        catch (error) {
          cap.signal.throwIfAborted();
          const problem = ['confirmed-not-started','runtime-not-found'].includes(error?.problem) ? error.problem : 'unknown';
          await cap.fail(item.deliveryId, problem);
          continue;
        }
        cap.signal.throwIfAborted();
        await cap.reply(item.deliveryId, answer);
      }
    },
  });
} catch { if (process.connected) process.send?.({ state: 'failed' }); process.exitCode = 1; }
finally { if (process.connected) process.disconnect(); }
