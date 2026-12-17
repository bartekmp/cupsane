import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultsStore, InvalidDefaultsError } from '../src/defaults-store.js';
import { createScanDefaults } from '../src/scan/preferences.js';

const SCAN_SETTINGS = {
  source: 'Flatbed',
  mode: 'Color',
  resolution: 300,
  area: { preset: 'a4', x: 0, y: 0, width: 210, height: 297 },
  format: 'pdf',
  quality: 'high',
};

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-defaults-'));
}

function plainStore(dir) {
  return createDefaultsStore({
    filePath: path.join(dir, 'defaults.json'),
    collection: 'items',
    sanitize: (settings) => ({ n: settings.n }),
  });
}

test('get returns nothing for a missing or corrupt file', async () => {
  const dir = await tempDir();
  const store = plainStore(dir);
  assert.deepEqual(await store.get(), {});
  for (const content of ['{oops', '[1]', '{"items":[]}', '{"items":"x"}']) {
    await fs.writeFile(path.join(dir, 'defaults.json'), content);
    assert.deepEqual(await store.get(), {}, content);
  }
});

test('set replaces one id and keeps the others, also through a new instance', async () => {
  const dir = await tempDir();
  const store = plainStore(dir);
  await store.set('a', { n: 1 });
  await store.set('b', { n: 2 });
  await store.set('a', { n: 3 });
  assert.deepEqual(await plainStore(dir).get(), { a: { n: 3 }, b: { n: 2 } });
});

test('set rejects bad ids, bad settings and too many entries', async () => {
  const store = plainStore(await tempDir());
  for (const id of ['', 1, null, 'x'.repeat(501)]) {
    assert.throws(() => store.set(id, {}), InvalidDefaultsError);
  }
  for (const settings of [null, [], 'x', 1]) {
    assert.throws(() => store.set('a', settings), InvalidDefaultsError);
  }
  for (let i = 0; i < 20; i++) {
    await store.set(`id${i}`, { n: i });
  }
  await assert.rejects(store.set('one-more', { n: 1 }), InvalidDefaultsError);
  await store.set('id0', { n: 99 }); // an existing id can still change
  assert.equal((await store.get()).id0.n, 99);
});

test('concurrent sets are serialised: none is lost, no temp file is left', async () => {
  const dir = await tempDir();
  const store = plainStore(dir);
  await Promise.all(Array.from({ length: 15 }, (_, i) => store.set(`id${i}`, { n: i })));
  assert.equal(Object.keys(await store.get()).length, 15);
  assert.deepEqual(await fs.readdir(dir), ['defaults.json']);
});

test('an id like __proto__ stays a plain entry', async () => {
  const store = plainStore(await tempDir());
  await store.set('__proto__', { n: 1 });
  const entries = await store.get();
  assert.deepEqual(Object.keys(entries), ['__proto__']);
  assert.equal({}.n, undefined);
});

test('scan defaults keep known keys, drop the rest and accept an old file with lastDevice', async () => {
  const dir = await tempDir();
  const old = { lastDevice: 'net:a', devices: { 'net:a': { ...SCAN_SETTINGS, evil: 1, resolution: '300' } } };
  await fs.writeFile(path.join(dir, 'scan-preferences.json'), JSON.stringify(old));
  const defaults = createScanDefaults(dir);
  const { resolution, ...rest } = SCAN_SETTINGS;
  assert.deepEqual(await defaults.get(), { 'net:a': rest });

  await defaults.set('net:b', { ...SCAN_SETTINGS, junk: true, area: { ...SCAN_SETTINGS.area, z: 1, x: 'no' } });
  const entries = await defaults.get();
  assert.deepEqual(Object.keys(entries), ['net:a', 'net:b']);
  assert.deepEqual(entries['net:b'].area, { preset: 'a4', y: 0, width: 210, height: 297 });
  const written = JSON.parse(await fs.readFile(path.join(dir, 'scan-preferences.json'), 'utf8'));
  assert.deepEqual(Object.keys(written), ['devices']);
});
