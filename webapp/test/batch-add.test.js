import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDiscovered, addressOf } from '../public/batch-add.js';

const printers = [
  { name: 'A', address: '10.0.0.1', port: 631 },
  { name: 'B', address: '10.0.0.2', port: 8631 },
  { name: 'C', address: '10.0.0.3', port: 631 },
];

function setup({ failOn = [], cancelAfter = Infinity } = {}) {
  const log = [];
  let started = 0;
  return {
    log,
    options: {
      async probe(address) {
        log.push(`probe ${address}`);
        if (failOn.includes(address)) throw new Error('unreachable');
        return { uri: `ipp://${address}/ipp/print`, suggestedName: `Q_${address}` };
      },
      async add(name, uri) {
        log.push(`add ${name} ${uri}`);
      },
      isCancelled: () => started >= cancelAfter,
      onState(printer, state) {
        if (state === 'adding') started += 1;
        log.push(`${printer.name}:${state}`);
      },
    },
  };
}

test('addressOf appends the port only when it is not 631', () => {
  assert.equal(addressOf(printers[0]), '10.0.0.1');
  assert.equal(addressOf(printers[1]), '10.0.0.2:8631');
});

test('adds every printer in order with the probed name', async () => {
  const { log, options } = setup();
  const names = await addDiscovered(printers, options);
  assert.deepEqual(names, ['Q_10.0.0.1', 'Q_10.0.0.2:8631', 'Q_10.0.0.3']);
  assert.deepEqual(log.slice(0, 4), [
    'A:adding', 'probe 10.0.0.1', 'add Q_10.0.0.1 ipp://10.0.0.1/ipp/print', 'A:added',
  ]);
});

test('a failure is reported and the rest still run', async () => {
  const { log, options } = setup({ failOn: ['10.0.0.2:8631'] });
  const names = await addDiscovered(printers, options);
  assert.deepEqual(names, ['Q_10.0.0.1', 'Q_10.0.0.3']);
  assert.ok(log.includes('B:failed'));
  assert.ok(log.includes('C:added'));
});

test('cancel stops before the next printer', async () => {
  const { log, options } = setup({ cancelAfter: 1 });
  const names = await addDiscovered(printers, options);
  assert.deepEqual(names, ['Q_10.0.0.1']);
  assert.ok(!log.includes('B:adding'));
});
