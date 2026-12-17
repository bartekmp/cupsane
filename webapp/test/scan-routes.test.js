import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/server.js';
import { createStore } from '../src/store.js';
import { toPdf } from '../src/convert.js';
import { createBatch } from '../src/scan/batch.js';
import { createLibrary } from '../src/scan/library.js';
import { createScanDefaults } from '../src/scan/preferences.js';
import { ScannerBusyError, ScannerUnreachableError, createScanner } from '../src/scan/sane.js';

const DEVICE = 'net:localhost:hpaio:/usb/Scanner?serial=1';
const SETTINGS = {
  mode: 'Color', resolution: 100, area: { x: 0, y: 0, width: 50, height: 80 },
};

function samplePng() {
  return sharp({
    create: {
      width: 400, height: 600, channels: 3, background: { r: 240, g: 240, b: 240 },
    },
  }).png().toBuffer();
}

function fakeScanner({ delayMs = 0, scanError = null, listError = null } = {}) {
  return {
    async listDevices() {
      if (listError) throw listError;
      return [{ id: DEVICE, label: 'HP Scanner' }];
    },
    async getOptions() {
      return { modes: ['Color'], resolutions: [100] };
    },
    async scan(id, settings) {
      if (scanError) throw scanError;
      await new Promise((resolve) => { setTimeout(resolve, delayMs); });
      return { png: await samplePng(), dpi: settings.resolution };
    },
    async preview() {
      return { png: await samplePng(), dpi: 100 };
    },
    isBusy() {
      return false;
    },
  };
}

async function setup({
  scanner = fakeScanner(), modules = ['print', 'scan'], ocrAvailable = false, wrapBatch = (b) => b,
} = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-scan-routes-'));
  const config = {
    ...loadConfig({}), dataDir, modules, scansDir: path.join(dataDir, 'scans'),
  };
  const batch = createBatch(path.join(dataDir, 'scan-batch'));
  const library = createLibrary(config.scansDir);
  const scanDefaults = createScanDefaults(dataDir);
  const deps = {
    scanner, batch: wrapBatch(batch), library, scanDefaults, ocrAvailable, convert: { toPdf }, cups: {},
  };
  if (modules.includes('print')) {
    deps.store = createStore(dataDir);
  }
  const app = buildApp(config, deps);
  return { app, batch, library };
}

// A save that reaches the render step fails with 500, so a 400 proves it failed fast.
function failOnRender(batch) {
  return {
    ...batch,
    async rawPath() {
      throw new Error('pages must not be rendered');
    },
  };
}

function post(app, url, payload) {
  return app.inject({ method: 'POST', url, payload });
}

async function scanPage(app) {
  const res = await post(app, '/api/scan/pages', { device: DEVICE, settings: SETTINGS });
  assert.equal(res.statusCode, 200);
  return res.json();
}

async function saveBatch(app, body = { format: 'pdf', quality: 'high' }) {
  const res = await post(app, '/api/scan/save', body);
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

test('GET /api/scan/devices lists devices', async () => {
  const { app } = await setup();
  const res = await app.inject('/api/scan/devices?refresh=1');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), [{ id: DEVICE, label: 'HP Scanner' }]);
});

test('GET /api/scan/devices: unreachable scanner is 502 scanner_unreachable', async () => {
  const listError = new ScannerUnreachableError('connect timeout');
  const { app } = await setup({ scanner: fakeScanner({ listError }) });
  const res = await app.inject('/api/scan/devices');
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'scanner_unreachable');
});

test('GET /api/scan/options passes the device id through', async () => {
  const { app } = await setup();
  const res = await app.inject(`/api/scan/options?device=${encodeURIComponent(DEVICE)}`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().modes, ['Color']);
});

test('an unlisted device is 400 invalid_request', async () => {
  const run = async (args) => Buffer.from(args[0] === '-f' ? `${DEVICE}\tHP Scanner\n` : '');
  const { app } = await setup({ scanner: createScanner({ configDir: '/unused', run }) });
  const unknown = 'net:evil.example:test:0';
  // One at a time: preview and scan share the scanner lock.
  const requests = [
    () => app.inject(`/api/scan/options?device=${encodeURIComponent(unknown)}`),
    () => post(app, '/api/scan/preview', { device: unknown, settings: SETTINGS }),
    () => post(app, '/api/scan/pages', { device: unknown, settings: SETTINGS }),
  ];
  for (const send of requests) {
    const res = await send();
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().code, 'invalid_request');
  }
});

test('POST /api/scan/preview returns a JPEG', async () => {
  const { app } = await setup();
  const res = await post(app, '/api/scan/preview', { device: DEVICE, settings: { mode: 'Color' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/jpeg');
  assert.equal((await sharp(res.rawPayload).metadata()).format, 'jpeg');
});

test('POST /api/scan/pages without a device is 400 invalid_request', async () => {
  const { app } = await setup();
  const res = await post(app, '/api/scan/pages', { settings: SETTINGS });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('POST /api/scan/pages: busy scanner is 409 scanner_busy', async () => {
  const { app } = await setup({ scanner: fakeScanner({ scanError: new ScannerBusyError() }) });
  const res = await post(app, '/api/scan/pages', { device: DEVICE, settings: SETTINGS });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'scanner_busy');
});

test('POST /api/scan/preview: busy scanner is 409 scanner_busy', async () => {
  const scanner = fakeScanner();
  scanner.preview = async () => {
    throw new ScannerBusyError();
  };
  const { app } = await setup({ scanner });
  const res = await post(app, '/api/scan/preview', { device: DEVICE, settings: { mode: 'Color' } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'scanner_busy');
});

test('scan then save pdf: one library entry, batch emptied', async () => {
  const { app } = await setup();
  const page = await scanPage(app);
  assert.equal(page.dpi, 100);
  assert.equal((await app.inject('/api/scan/batch')).json().length, 1);

  const saved = await saveBatch(app);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].ext, 'pdf');
  assert.match(saved[0].name, /^scan-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}$/);

  assert.deepEqual((await app.inject('/api/scan/batch')).json(), []);
  const scans = (await app.inject('/api/scans')).json();
  assert.equal(scans.entries.length, 1);
  assert.equal(scans.totalBytes, saved[0].size);

  const thumb = await app.inject(`/api/scans/${saved[0].id}/thumbnail`);
  assert.equal(thumb.statusCode, 200);
  assert.equal(thumb.headers['content-type'], 'image/jpeg');
});

test('save with keepBatch keeps the pages', async () => {
  const { app } = await setup();
  await scanPage(app);
  await saveBatch(app, { format: 'pdf', quality: 'high', keepBatch: true });
  assert.equal((await app.inject('/api/scan/batch')).json().length, 1);
});

test('save jpeg of two pages names files -1 and -2', async () => {
  const { app } = await setup();
  await scanPage(app);
  await scanPage(app);
  const saved = await saveBatch(app, { format: 'jpeg', quality: null, name: 'Faktura' });
  assert.deepEqual(saved.map((entry) => entry.name).sort(), ['Faktura-1', 'Faktura-2']);
});

test('save keeps pages scanned while it was rendering', async () => {
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  // Holds the save inside its render step until the test opens the gate.
  const wrapBatch = (batch) => ({
    ...batch,
    async rawPath(id) {
      await gate;
      return batch.rawPath(id);
    },
  });
  const { app, batch } = await setup({ wrapBatch });
  await scanPage(app);

  const saving = post(app, '/api/scan/save', { format: 'pdf' });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const late = await batch.add({ png: await samplePng(), dpi: 100 });
  openGate();

  const res = await saving;
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json()[0].pageCount, 1);
  assert.deepEqual((await batch.list()).map((p) => p.id), [late.id]);
});

test('save of an empty batch is 400 invalid_request', async () => {
  const { app } = await setup();
  const res = await post(app, '/api/scan/save', { format: 'pdf' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('save pdf-ocr without tesseract is 400 ocr_unavailable', async () => {
  const { app } = await setup({ ocrAvailable: false, wrapBatch: failOnRender });
  await scanPage(app);
  const res = await post(app, '/api/scan/save', { format: 'pdf-ocr' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'ocr_unavailable');
});

test('save with an unknown format is 400 invalid_request', async () => {
  const { app } = await setup({ wrapBatch: failOnRender });
  await scanPage(app);
  const res = await post(app, '/api/scan/save', { format: 'bmp' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('page image: thumb and full sizes', async () => {
  const { app } = await setup();
  const page = await scanPage(app);
  const thumb = await app.inject(`/api/scan/batch/pages/${page.id}/image?size=thumb`);
  assert.equal(thumb.statusCode, 200);
  assert.equal(thumb.headers['content-type'], 'image/jpeg');
  const full = await app.inject(`/api/scan/batch/pages/${page.id}/image?size=full`);
  const meta = await sharp(full.rawPayload).metadata();
  assert.deepEqual([meta.width, meta.height], [400, 600]);
  const thumbMeta = await sharp(thumb.rawPayload).metadata();
  assert.deepEqual([thumbMeta.width, thumbMeta.height], [213, 320]);
});

test('page image: only a versioned URL is cacheable', async () => {
  const { app } = await setup();
  const page = await scanPage(app);
  const versioned = await app.inject(`/api/scan/batch/pages/${page.id}/image?size=thumb&v=abc`);
  assert.equal(versioned.statusCode, 200);
  assert.equal(versioned.headers['cache-control'], 'private, max-age=31536000, immutable');
  const plain = await app.inject(`/api/scan/batch/pages/${page.id}/image?size=thumb`);
  assert.equal(plain.headers['cache-control'], undefined);
});

test('page image: unknown page and vanished file are 404 not_found', async () => {
  const { app, batch } = await setup();
  const missing = await app.inject('/api/scan/batch/pages/nope/image');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, 'not_found');

  const page = await scanPage(app);
  await fs.rm(await batch.rawPath(page.id));
  const vanished = await app.inject(`/api/scan/batch/pages/${page.id}/image`);
  assert.equal(vanished.statusCode, 404);
  assert.equal(vanished.json().code, 'not_found');
});

test('PATCH page edits, bad edits are 400 invalid_request', async () => {
  const { app } = await setup();
  const page = await scanPage(app);
  const url = `/api/scan/batch/pages/${page.id}`;
  const ok = await app.inject({ method: 'PATCH', url, payload: { edits: { rotate: 90 } } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().edits.rotate, 90);

  const bad = await app.inject({ method: 'PATCH', url, payload: { edits: { rotate: 45 } } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, 'invalid_request');
});

test('POST batch order reorders; non-array ids is 400 invalid_request', async () => {
  const { app } = await setup();
  const a = await scanPage(app);
  const b = await scanPage(app);
  const res = await post(app, '/api/scan/batch/order', { ids: [b.id, a.id] });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().map((p) => p.id), [b.id, a.id]);

  const bad = await post(app, '/api/scan/batch/order', { ids: 'nope' });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, 'invalid_request');
});

test('DELETE page and whole batch', async () => {
  const { app } = await setup();
  const a = await scanPage(app);
  await scanPage(app);
  const one = await app.inject({ method: 'DELETE', url: `/api/scan/batch/pages/${a.id}` });
  assert.equal(one.statusCode, 204);
  assert.equal((await app.inject('/api/scan/batch')).json().length, 1);
  const all = await app.inject({ method: 'DELETE', url: '/api/scan/batch' });
  assert.equal(all.statusCode, 204);
  assert.deepEqual((await app.inject('/api/scan/batch')).json(), []);
});

test('aborted scan request still adds the page to the batch', async () => {
  const { app } = await setup({ scanner: fakeScanner({ delayMs: 300 }) });
  await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const { port } = app.server.address();
    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${port}/api/scan/pages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device: DEVICE, settings: SETTINGS }),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(request, { name: 'AbortError' });

    let pages = [];
    for (let i = 0; i < 40 && pages.length === 0; i++) {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      pages = (await app.inject('/api/scan/batch')).json();
    }
    assert.equal(pages.length, 1);
  } finally {
    await app.close();
  }
});

test('rename keeps the Polish name in Content-Disposition', async () => {
  const { app } = await setup();
  await scanPage(app);
  const [entry] = await saveBatch(app);
  const rename = await app.inject({ method: 'PATCH', url: `/api/scans/${entry.id}`, payload: { name: 'Umowa zażółć' } });
  assert.equal(rename.statusCode, 200);
  assert.equal(rename.json().name, 'Umowa zażółć');

  const res = await app.inject(`/api/scans/${entry.id}/file`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.ok(res.headers['content-disposition'].startsWith('attachment;'));
  assert.ok(res.headers['content-disposition'].includes("filename*=UTF-8''Umowa%20za%C5%BC%C3%B3%C5%82%C4%87.pdf"));
});

test('GET /api/scans/:id/view serves a PDF inline', async () => {
  const { app } = await setup();
  await scanPage(app);
  const [entry] = await saveBatch(app);
  const res = await app.inject(`/api/scans/${entry.id}/view`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.headers['content-disposition'], undefined);
  assert.equal(res.rawPayload.subarray(0, 4).toString(), '%PDF');
});

test('GET /api/scans/:id/view converts a TIFF to PNG for the browser', async () => {
  const { app } = await setup();
  await scanPage(app);
  const [entry] = await saveBatch(app, { format: 'tiff', quality: 'none' });
  const res = await app.inject(`/api/scans/${entry.id}/view`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.rawPayload.subarray(1, 4).toString(), 'PNG');
});

test('GET /api/scans/:id/view of an unknown id is 404', async () => {
  const { app } = await setup();
  const res = await app.inject('/api/scans/nope/view');
  assert.equal(res.statusCode, 404);
});

test('rename to an empty name is 400 invalid_request', async () => {
  const { app } = await setup();
  await scanPage(app);
  const [entry] = await saveBatch(app);
  const res = await app.inject({ method: 'PATCH', url: `/api/scans/${entry.id}`, payload: { name: ' / ' } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('DELETE one scan and all scans', async () => {
  const { app } = await setup();
  await scanPage(app);
  const [first] = await saveBatch(app, { format: 'pdf', keepBatch: true });
  await saveBatch(app, { format: 'pdf' });
  const one = await app.inject({ method: 'DELETE', url: `/api/scans/${first.id}` });
  assert.equal(one.statusCode, 204);
  assert.equal((await app.inject('/api/scans')).json().entries.length, 1);
  const all = await app.inject({ method: 'DELETE', url: '/api/scans' });
  assert.equal(all.statusCode, 204);
  assert.deepEqual((await app.inject('/api/scans')).json(), { entries: [], totalBytes: 0 });
  const gone = await app.inject(`/api/scans/${first.id}/file`);
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.json().code, 'not_found');
});

test('POST /api/scans/:id/print adds the scan to the print queue', async () => {
  const { app } = await setup();
  await scanPage(app);
  const [entry] = await saveBatch(app, { format: 'pdf', name: 'Umowa' });
  const res = await post(app, `/api/scans/${entry.id}/print`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().name, 'Umowa.pdf');

  const files = (await app.inject('/api/files')).json();
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'Umowa.pdf');
});

test('POST /api/scans/:id/print is 404 not_found without the print module', async () => {
  const { app } = await setup({ modules: ['scan'] });
  await scanPage(app);
  const [entry] = await saveBatch(app);
  const res = await post(app, `/api/scans/${entry.id}/print`);
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'not_found');
});

test('scan defaults: GET is empty at first, PUT merges one device and keeps the others', async () => {
  const { app } = await setup();
  const first = await app.inject('/api/scan/defaults');
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { devices: {} });

  const put = (device, settings) => app.inject({ method: 'PUT', url: '/api/scan/defaults', payload: { device, settings } });
  assert.equal((await put('net:a', { mode: 'Gray', resolution: 300, junk: 1 })).statusCode, 204);
  assert.equal((await put('net:b', { mode: 'Color' })).statusCode, 204);
  const second = await app.inject('/api/scan/defaults');
  assert.deepEqual(second.json(), {
    devices: { 'net:a': { mode: 'Gray', resolution: 300 }, 'net:b': { mode: 'Color' } },
  });
});

test('PUT /api/scan/defaults rejects a bad body with 400 invalid_request', async () => {
  const { app } = await setup();
  for (const payload of [{}, { device: 'a' }, { device: '', settings: {} }, { device: 'a', settings: [] }]) {
    const res = await app.inject({ method: 'PUT', url: '/api/scan/defaults', payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.equal(res.json().code, 'invalid_request');
  }
});

test('PUT /api/scan/defaults rejects an oversized body', async () => {
  const { app } = await setup();
  const payload = { device: 'a', settings: { mode: 'x'.repeat(70 * 1024) } };
  const res = await app.inject({ method: 'PUT', url: '/api/scan/defaults', payload });
  assert.equal(res.statusCode, 413);
});

test('scan defaults routes exist only when the scan module is on', async () => {
  const { app } = await setup({ modules: ['print'] });
  assert.equal((await app.inject('/api/scan/defaults')).statusCode, 404);
});
