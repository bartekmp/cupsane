import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../src/scan/limiter.js';

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

test('limiter runs at most max tasks at once, in order', async () => {
  const run = createLimiter(2);
  let active = 0;
  let maxActive = 0;
  const started = [];
  const task = (n) => async () => {
    started.push(n);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(10);
    active -= 1;
    return n;
  };
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => run(task(n))));
  assert.deepEqual(results, [1, 2, 3, 4, 5]);
  assert.deepEqual(started, [1, 2, 3, 4, 5]);
  assert.equal(maxActive, 2);
});

test('a failing task rejects its caller and frees its slot', async () => {
  const run = createLimiter(1);
  await assert.rejects(run(async () => { throw new Error('boom'); }), /boom/);
  await assert.rejects(run(() => { throw new Error('sync boom'); }), /sync boom/);
  assert.equal(await run(async () => 'ok'), 'ok');
});
