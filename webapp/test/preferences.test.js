import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPreferences, sanitizePreferences } from '../src/scan/preferences.js';

const EMPTY = { lastDevice: '', devices: {} };

const DEVICE_SETTINGS = {
  source: 'Flatbed',
  mode: 'Color',
  resolution: 300,
  area: { preset: 'a4', x: 0, y: 0, width: 210, height: 297 },
  format: 'pdf',
  quality: 'high',
};

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-prefs-'));
}

test('get returns empty preferences for a missing or corrupt file', async () => {
  const dir = await tempDir();
  const preferences = createPreferences(dir);
  assert.deepEqual(await preferences.get(), EMPTY);
  await fs.writeFile(path.join(dir, 'scan-preferences.json'), '{oops');
  assert.deepEqual(await preferences.get(), EMPTY);
  await fs.writeFile(path.join(dir, 'scan-preferences.json'), '[1]');
  assert.deepEqual(await preferences.get(), EMPTY);
});

test('set then get roundtrips, also through a new instance', async () => {
  const dir = await tempDir();
  const saved = { lastDevice: 'net:a', devices: { 'net:a': DEVICE_SETTINGS } };
  await createPreferences(dir).set(saved);
  assert.deepEqual(await createPreferences(dir).get(), saved);
});

test('sanitizePreferences keeps known keys and drops the rest', () => {
  const clean = sanitizePreferences({
    lastDevice: 'a',
    extra: 1,
    devices: {
      a: {
        ...DEVICE_SETTINGS, evil: 'x', resolution: '300', quality: null, area: { ...DEVICE_SETTINGS.area, z: 1, x: 'no' },
      },
    },
  });
  assert.deepEqual(clean, {
    lastDevice: 'a',
    devices: {
      a: {
        source: 'Flatbed',
        mode: 'Color',
        format: 'pdf',
        quality: null,
        area: { preset: 'a4', y: 0, width: 210, height: 297 },
      },
    },
  });
});

test('sanitizePreferences rejects bad shapes', () => {
  const bad = [
    null, [], 'x', { devices: [] }, { lastDevice: 1, devices: {} },
    { lastDevice: 'x'.repeat(501), devices: {} },
    { devices: { a: 'text' } },
    { devices: { a: [] } },
    { devices: { ['x'.repeat(501)]: {} } },
    { devices: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`d${i}`, {}])) },
  ];
  for (const input of bad) {
    assert.equal(sanitizePreferences(input), null, JSON.stringify(input)?.slice(0, 60));
  }
});

test('sanitizePreferences defaults a missing lastDevice', () => {
  assert.deepEqual(sanitizePreferences({ devices: {} }), EMPTY);
});

test('concurrent sets are serialised: the last one wins, no temp file is left', async () => {
  const dir = await tempDir();
  const preferences = createPreferences(dir);
  const writes = Array.from({ length: 20 }, (_, i) => preferences.set({ lastDevice: `d${i}`, devices: {} }));
  await Promise.all(writes);
  assert.equal((await preferences.get()).lastDevice, 'd19');
  assert.deepEqual(await fs.readdir(dir), ['scan-preferences.json']);
});
