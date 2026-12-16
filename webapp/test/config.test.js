import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseModules } from '../src/config.js';

test('loadConfig scan defaults', () => {
  const config = loadConfig({});
  assert.deepEqual(config.modules, ['print']);
  assert.equal(config.saneHost, 'localhost');
  assert.equal(config.sanePort, undefined);
  assert.equal(config.scansDir, '/data/scans');
  assert.equal(config.ocrLang, 'pol+eng');
});

test('loadConfig scan env overrides', () => {
  const config = loadConfig({
    MODULES: 'scan', SANE_HOST: 'scanner', DATA_DIR: '/srv', OCR_LANG: 'eng',
  });
  assert.deepEqual(config.modules, ['scan']);
  assert.equal(config.saneHost, 'scanner');
  assert.equal(config.scansDir, '/srv/scans');
  assert.equal(config.ocrLang, 'eng');
  assert.equal(loadConfig({ SCANS_DIR: '/mnt/s' }).scansDir, '/mnt/s');
});

test('parseModules trims and splits', () => {
  assert.deepEqual(parseModules('print, scan'), ['print', 'scan']);
});

test('parseModules rejects unknown module', () => {
  assert.throws(() => parseModules('print,fax'), /fax/);
});

test('parseModules rejects empty list', () => {
  assert.throws(() => parseModules(''));
});
