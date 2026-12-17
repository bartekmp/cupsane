import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { formatBytes, formatStatus } from '../public/format.js';

const STATES = ['queued', 'printing', 'done', 'canceled', 'failed', 'archived'];

test('formatBytes uses 1024-based units with one decimal above 1 KB', () => {
  const cases = [
    [0, '0 B'],
    [512, '512 B'],
    [1023, '1023 B'],
    [1024, '1 KB'],
    [1536, '1.5 KB'],
    [4.2 * 1024 * 1024, '4.2 MB'],
    [5 * 1024 * 1024, '5 MB'],
    [1.1 * 1024 ** 3, '1.1 GB'],
  ];
  for (const [bytes, expected] of cases) {
    assert.equal(formatBytes(bytes), expected, `${bytes}`);
  }
});

test('formatBytes uses a decimal comma for Polish', () => {
  assert.equal(formatBytes(1536, 'pl'), '1,5 KB');
  assert.equal(formatBytes(1024, 'pl'), '1 KB');
});

test('formatStatus returns an existing i18n key for every job state', async () => {
  const url = new URL('../public/i18n/en.json', import.meta.url);
  const en = JSON.parse(await fs.readFile(url, 'utf8'));
  for (const state of STATES) {
    const key = formatStatus(state);
    assert.equal(key, `history.status.${state}`);
    assert.ok(en[key], `missing ${key}`);
  }
});

test('supplyColor accepts only #rrggbb', async () => {
  const { supplyColor } = await import('../public/format.js');
  assert.equal(supplyColor('#00FFaa'), '#00FFaa');
  for (const bad of ['red', '#fff', '#00FFaa;x', 'url(x)', '', null, undefined]) {
    assert.equal(supplyColor(bad), null);
  }
});
