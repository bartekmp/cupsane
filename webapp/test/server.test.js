import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/server.js';
import { describeRequester } from '../src/requester.js';

function fakeDeps() {
  return { store: {}, convert: {}, cups: {} };
}

test('loadConfig defaults', () => {
  assert.deepEqual(loadConfig({}), { port: 8633, cupsServer: 'localhost:631',
    dataDir: '/data', historyDir: '/data/history', retentionHours: 72,
    maxUploadBytes: 50 * 1024 * 1024, modules: ['print'], saneHost: 'localhost',
    scansDir: '/data/scans', ocrLang: 'pol+eng' });
});

test('loadConfig historyDir follows DATA_DIR and HISTORY_DIR', () => {
  assert.equal(loadConfig({ DATA_DIR: '/srv' }).historyDir, '/srv/history');
  assert.equal(loadConfig({ HISTORY_DIR: '/mnt/h' }).historyDir, '/mnt/h');
});

test('buildApp defaults requester to describeRequester', () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  assert.equal(app.deps.requester, describeRequester);
});

test('GET /api/health', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/api/health');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
});

test('GET / serves index.html', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.match(res.body, /<html/);
});

test('GET /vendor/pdfjs/pdf.min.mjs serves pdf.js', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/vendor/pdfjs/pdf.min.mjs');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /javascript/);
});

test('GET /vendor/beercss/beer.min.css serves Beer CSS', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/vendor/beercss/beer.min.css');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/css/);
});

test('unknown /api route returns not_found code', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/api/x');
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'not_found');
});

test('GET /print and /scan serve the same page as /', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const root = await app.inject('/');
  assert.equal(root.statusCode, 200);
  for (const url of ['/print', '/print/', '/scan', '/scan/']) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 200, url);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.equal(res.body, root.body);
  }
});

test('unknown paths still 404, /api too', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  assert.equal((await app.inject('/printer')).statusCode, 404);
  const api = await app.inject('/api/nope');
  assert.equal(api.statusCode, 404);
  assert.equal(api.json().code, 'not_found');
});
