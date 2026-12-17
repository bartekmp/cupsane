import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/server.js';
import { NotFoundError } from '../src/store.js';

function fakeDeps() {
  return { store: { list: async () => [] }, convert: {}, cups: {} };
}

test('scan-only: print routes return not_found', async () => {
  const app = buildApp({ ...loadConfig({}), modules: ['scan'] }, fakeDeps());
  const res = await app.inject('/api/files');
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'not_found');
});

test('scan-only: GET /api/config', async () => {
  const app = buildApp({ ...loadConfig({}), modules: ['scan'] }, fakeDeps());
  const res = await app.inject('/api/config');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { modules: ['scan'], ocr: false, start: null });
});

test('GET /api/config reports ocr from deps', async () => {
  const app = buildApp(loadConfig({}), { ...fakeDeps(), ocrAvailable: true });
  const res = await app.inject('/api/config');
  assert.deepEqual(res.json(), { modules: ['print'], ocr: true, start: null });
});

test('default modules: print routes stay enabled', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/api/files');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), []);
});

test('scan-only: errors use the { code, message } shape', async () => {
  const app = buildApp({ ...loadConfig({}), modules: ['scan'] }, fakeDeps());
  app.get('/api/boom', async () => {
    throw new NotFoundError('gone');
  });
  const res = await app.inject('/api/boom');
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { code: 'not_found', message: 'File not found: gone' });
});

test('GET /api/config start follows X-Cupsane-Start', async () => {
  const app = buildApp({ ...loadConfig({}), modules: ['print', 'scan'] }, fakeDeps());
  const start = async (headers) => (await app.inject({ url: '/api/config', headers })).json().start;
  assert.equal(await start({ 'x-cupsane-start': 'scan' }), 'scan');
  assert.equal(await start({ 'x-cupsane-start': 'PRINT' }), 'print');
  assert.equal(await start({ 'x-cupsane-start': 'bogus' }), null);
  assert.equal(await start({}), null);
});

test('GET /api/config start ignores a disabled module', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject({ url: '/api/config', headers: { 'x-cupsane-start': 'scan' } });
  assert.equal(res.json().start, null);
});

test('scan-only: print defaults routes return not_found', async () => {
  const app = buildApp({ ...loadConfig({}), modules: ['scan'] }, fakeDeps());
  const res = await app.inject('/api/print/defaults');
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'not_found');
});
