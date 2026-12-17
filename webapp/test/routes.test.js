import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/server.js';
import { createStore } from '../src/store.js';
import { createPrintDefaults } from '../src/print-defaults.js';
import { createHistory } from '../src/history.js';
import { toPdf, PasswordRequiredError, PasswordWrongError } from '../src/convert.js';
import { describeRequester } from '../src/requester.js';
import { CupsError, InvalidInputError } from '../src/cups.js';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const BOUNDARY = 'testboundary';

function fakeCups() {
  const calls = [];
  return {
    calls,
    async listPrinters() {
      return [{ name: 'office', isDefault: true }];
    },
    async printerExists(name) {
      return name === 'office';
    },
    async getPrinterOptions() {
      return [{ key: 'Duplex', label: 'Duplex', default: 'None', choices: ['None'] }];
    },
    async renamePrinter(name, label) {
      calls.push({ name, label });
    },
    async probePrinter(address) {
      calls.push({ probe: address });
      return { uri: 'ipp://10.0.0.5/ipp/print', model: 'Laser X', suggestedName: 'Laser_X' };
    },
    async addPrinter(name, uri) {
      calls.push({ add: name, uri });
    },
    async removePrinter(name) {
      calls.push({ remove: name });
      if (name !== 'office') throw new InvalidInputError('unknown printer');
    },
    async printPdf(name, pdf, options, copies) {
      calls.push({ name, pdf, options, copies });
      return { jobId: `${name}-${calls.length}` };
    },
    async getSupplies(name) {
      if (name !== 'office') throw new InvalidInputError('unknown printer');
      return [{ name: 'Black Toner', type: 'toner', color: '#000000', level: 60, low: false }];
    },
    async getJobStates() {
      return new Map([['office-1', { state: 'printing', message: 'warming up', pagesDone: 1 }]]);
    },
  };
}

async function setup({
  cups = fakeCups(), maxUploadBytes, discoverPrinters = async () => [], convert = { toPdf },
} = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-routes-'));
  const config = { ...loadConfig({}), dataDir };
  if (maxUploadBytes) config.maxUploadBytes = maxUploadBytes;
  const store = createStore(dataDir);
  const printDefaults = createPrintDefaults(dataDir);
  const history = createHistory(path.join(dataDir, 'history'));
  // No real reverse DNS in tests.
  const requester = (info) => describeRequester(info, { reverse: async () => [] });
  const app = buildApp(config, {
    store, convert, cups, history, requester, discoverPrinters, printDefaults,
  });
  return {
    app, cups, dataDir, history, store,
  };
}

function fieldPart(name, value) {
  return Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
}

// fields: [{ name, value }] written before the files, or after them when fieldsLast.
function multipart(files, fields = [], fieldsLast = false) {
  const parts = fieldsLast ? [] : fields.map((f) => fieldPart(f.name, f.value));
  for (const { name, content } of files) {
    parts.push(Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n`
      + 'Content-Type: application/octet-stream\r\n\r\n',
    ));
    parts.push(content);
    parts.push(Buffer.from('\r\n'));
  }
  if (fieldsLast) parts.push(...fields.map((f) => fieldPart(f.name, f.value)));
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(parts);
}

async function upload(app, files, fields, fieldsLast) {
  return app.inject({
    method: 'POST',
    url: '/api/files',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipart(files, fields, fieldsLast),
  });
}

async function fixture(name) {
  return { name, content: await fs.readFile(new URL(name, FIXTURES)) };
}

async function uploadSample(app, count = 1) {
  const sample = await fixture('sample.pdf');
  const res = await upload(app, Array(count).fill(sample));
  assert.equal(res.statusCode, 200);
  return res.json();
}

test('upload pdf then list it', async () => {
  const { app } = await setup();
  const added = await uploadSample(app);
  assert.equal(added.length, 1);
  assert.equal(added[0].name, 'sample.pdf');
  assert.equal(added[0].pageCount, 2);

  const res = await app.inject('/api/files');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().length, 1);
});

test('upload of unsupported and broken files is rejected', async () => {
  const { app, dataDir } = await setup();

  const exe = await upload(app, [{ name: 'x.exe', content: Buffer.from('MZ') }]);
  assert.equal(exe.statusCode, 415);
  assert.equal(exe.json().code, 'unsupported_type');

  const garbage = await upload(app, [await fixture('garbage.pdf')]);
  assert.equal(garbage.statusCode, 422);
  assert.equal(garbage.json().code, 'conversion_failed');

  assert.deepEqual(await fs.readdir(path.join(dataDir, 'files')), []);
  assert.deepEqual((await app.inject('/api/files')).json(), []);
});

test('failed file in multi-file upload keeps earlier files', async () => {
  const { app } = await setup();
  const res = await upload(app, [
    await fixture('sample.pdf'),
    { name: 'x.exe', content: Buffer.from('MZ') },
    await fixture('sample.pdf'),
  ]);
  assert.equal(res.statusCode, 415);
  assert.equal((await app.inject('/api/files')).json().length, 1);
});

// Stands in for qpdf: accepts only the password "secret".
function fakeProtectedConvert() {
  const seen = [];
  return {
    seen,
    toPdf: async (buffer, filename, password) => {
      seen.push(password);
      if (password === undefined) throw new PasswordRequiredError();
      if (password !== 'secret') throw new PasswordWrongError();
      return toPdf(buffer, filename);
    },
  };
}

test('upload reports password_required and password_wrong with their codes', async () => {
  const convert = fakeProtectedConvert();
  const { app } = await setup({ convert });
  const sample = await fixture('sample.pdf');

  const none = await upload(app, [sample]);
  assert.equal(none.statusCode, 422);
  assert.equal(none.json().code, 'password_required');

  const wrong = await upload(app, [sample], [{ name: 'password', value: 'nope' }]);
  assert.equal(wrong.statusCode, 422);
  assert.equal(wrong.json().code, 'password_wrong');
  assert.deepEqual((await app.inject('/api/files')).json(), []);
});

test('upload password field before the file is used, after it is never silently ignored', async () => {
  const convert = fakeProtectedConvert();
  const { app } = await setup({ convert });
  const sample = await fixture('sample.pdf');
  const fields = [{ name: 'password', value: 'secret' }];

  assert.equal((await upload(app, [sample], fields)).statusCode, 200);
  assert.deepEqual(convert.seen, ['secret']);

  const late = await upload(app, [sample], fields, true);
  assert.equal(late.statusCode, 422);
  assert.equal(late.json().code, 'password_required');
  assert.equal((await app.inject('/api/files')).json().length, 1);
});

test('upload over the size limit returns 413', async () => {
  const { app } = await setup({ maxUploadBytes: 100 });
  const res = await upload(app, [await fixture('sample.pdf')]);
  assert.equal(res.statusCode, 413);
  assert.equal(res.json().code, 'too_large');
});

test('PATCH updates selected and pages', async () => {
  const { app } = await setup();
  const [entry] = await uploadSample(app);
  const res = await app.inject({
    method: 'PATCH', url: `/api/files/${entry.id}`, payload: { selected: false, pages: '2' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().selected, false);
  assert.equal(res.json().pages, '2');
});

test('PATCH with out-of-range pages returns 400 range_invalid', async () => {
  const { app } = await setup();
  const [entry] = await uploadSample(app);
  const res = await app.inject({
    method: 'PATCH', url: `/api/files/${entry.id}`, payload: { pages: '9' },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'range_invalid');
  assert.equal((await app.inject('/api/files')).json()[0].pages, '');
});

test('PATCH unknown id returns 404 not_found', async () => {
  const { app } = await setup();
  const res = await app.inject({ method: 'PATCH', url: '/api/files/nope', payload: { selected: true } });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'not_found');
});

test('PATCH with wrong body type returns 400 invalid_request', async () => {
  const { app } = await setup();
  const [entry] = await uploadSample(app);
  const res = await app.inject({
    method: 'PATCH', url: `/api/files/${entry.id}`, payload: { selected: 'maybe' },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('PATCH placement on an image file', async () => {
  const { app } = await setup();
  const res = await upload(app, [await fixture('sample.png')]);
  const [entry] = res.json();
  assert.equal(entry.image.placement, 'fit');

  const patched = await app.inject({
    method: 'PATCH', url: `/api/files/${entry.id}`, payload: { placement: 'width', widthMm: 100 },
  });
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.json().image.placement, 'width');
  assert.equal(patched.json().image.widthMm, 100);
});

test('PATCH placement on a document returns 400 invalid_request', async () => {
  const { app } = await setup();
  const [entry] = await uploadSample(app);
  const res = await app.inject({
    method: 'PATCH', url: `/api/files/${entry.id}`, payload: { placement: 'fill' },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('PATCH widthMm 5 returns 400', async () => {
  const { app } = await setup();
  const [entry] = (await upload(app, [await fixture('sample.png')])).json();
  const res = await app.inject({
    method: 'PATCH', url: `/api/files/${entry.id}`, payload: { widthMm: 5 },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('PUT order reorders and rejects mismatched ids', async () => {
  const { app } = await setup();
  const [a, b] = await uploadSample(app, 2);
  const ok = await app.inject({ method: 'PUT', url: '/api/files/order', payload: { ids: [b.id, a.id] } });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json().map((e) => e.id), [b.id, a.id]);

  const bad = await app.inject({ method: 'PUT', url: '/api/files/order', payload: { ids: [a.id] } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, 'order_mismatch');
});

test('DELETE removes a file', async () => {
  const { app } = await setup();
  const [entry] = await uploadSample(app);
  const res = await app.inject({ method: 'DELETE', url: `/api/files/${entry.id}` });
  assert.equal(res.statusCode, 204);
  assert.deepEqual((await app.inject('/api/files')).json(), []);

  const again = await app.inject({ method: 'DELETE', url: `/api/files/${entry.id}` });
  assert.equal(again.statusCode, 404);
});

test('GET printers and printer options', async () => {
  const { app } = await setup();
  const printers = await app.inject('/api/printers');
  assert.equal(printers.statusCode, 200);
  assert.deepEqual(printers.json(), [{ name: 'office', isDefault: true }]);

  const options = await app.inject('/api/printers/office/options');
  assert.equal(options.statusCode, 200);
  assert.equal(options.json()[0].key, 'Duplex');
});

test('PATCH printer label renames it', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({ method: 'PATCH', url: '/api/printers/office', payload: { label: 'Laser' } });
  assert.equal(res.statusCode, 204);
  assert.deepEqual(cups.calls, [{ name: 'office', label: 'Laser' }]);
});

test('PATCH printer without a label is rejected', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({ method: 'PATCH', url: '/api/printers/office', payload: {} });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
  assert.equal(cups.calls.length, 0);
});

test('GET printers/discover returns the discovered printers, not captured by /:name', async () => {
  const found = [{ name: 'Laser X', address: '10.0.0.5', port: 631, model: 'Laser X' }];
  const { app, cups } = await setup({ discoverPrinters: async () => found });
  const res = await app.inject({ method: 'GET', url: '/api/printers/discover' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { printers: found });
  assert.deepEqual(cups.calls, []);
});

test('GET printers/discover maps a discovery failure to 502 discovery_failed', async () => {
  const { app } = await setup({
    discoverPrinters: async () => { throw new Error('mDNS failed: bind failed'); },
  });
  const res = await app.inject({ method: 'GET', url: '/api/printers/discover' });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.json(), { code: 'discovery_failed', message: 'mDNS failed: bind failed' });
});

test('POST printers/probe returns probe result', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({ method: 'POST', url: '/api/printers/probe', payload: { address: '10.0.0.5' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { uri: 'ipp://10.0.0.5/ipp/print', model: 'Laser X', suggestedName: 'Laser_X' });
  assert.deepEqual(cups.calls, [{ probe: '10.0.0.5' }]);
});

test('POST printers/probe without address is rejected', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({ method: 'POST', url: '/api/printers/probe', payload: {} });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
  assert.equal(cups.calls.length, 0);
});

test('POST printers/probe maps InvalidInputError to 400 and CupsError to 502', async () => {
  const cups = fakeCups();
  const { app } = await setup({ cups });
  cups.probePrinter = async () => { throw new InvalidInputError('bad address'); };
  let res = await app.inject({ method: 'POST', url: '/api/printers/probe', payload: { address: 'x' } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
  cups.probePrinter = async () => { throw new CupsError('unreachable'); };
  res = await app.inject({ method: 'POST', url: '/api/printers/probe', payload: { address: 'x' } });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'cups_error');
});

test('POST printers adds a printer and returns 201 with its name', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({
    method: 'POST', url: '/api/printers', payload: { name: 'Laser_X', uri: 'ipp://10.0.0.5/ipp/print' },
  });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.json(), { name: 'Laser_X' });
  assert.deepEqual(cups.calls, [{ add: 'Laser_X', uri: 'ipp://10.0.0.5/ipp/print' }]);
});

test('POST printers with missing fields is rejected', async () => {
  const { app, cups } = await setup();
  for (const payload of [{}, { name: 'a' }, { uri: 'ipp://x' }, { name: { a: 1 }, uri: 'ipp://x' }]) {
    const res = await app.inject({ method: 'POST', url: '/api/printers', payload });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().code, 'invalid_request');
  }
  assert.equal(cups.calls.length, 0);
});

test('POST printers maps InvalidInputError to 400 and CupsError to 502', async () => {
  const cups = fakeCups();
  const { app } = await setup({ cups });
  const payload = { name: 'a', uri: 'ipp://x' };
  cups.addPrinter = async () => { throw new InvalidInputError('bad uri'); };
  let res = await app.inject({ method: 'POST', url: '/api/printers', payload });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
  cups.addPrinter = async () => { throw new CupsError('lpadmin failed'); };
  res = await app.inject({ method: 'POST', url: '/api/printers', payload });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'cups_error');
});

test('DELETE printer removes it', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({ method: 'DELETE', url: '/api/printers/office' });
  assert.equal(res.statusCode, 204);
  assert.deepEqual(cups.calls, [{ remove: 'office' }]);
});

test('DELETE unknown printer surfaces InvalidInputError as 400', async () => {
  const { app } = await setup();
  const res = await app.inject({ method: 'DELETE', url: '/api/printers/ghost' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('DELETE printer maps CupsError to 502', async () => {
  const cups = fakeCups();
  const { app } = await setup({ cups });
  cups.removePrinter = async () => { throw new CupsError('lpadmin failed'); };
  const res = await app.inject({ method: 'DELETE', url: '/api/printers/office' });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'cups_error');
});

test('preview merges selected files with their page ranges', async () => {
  const { app } = await setup();
  const [a, b, c] = await uploadSample(app, 3);
  await app.inject({ method: 'PATCH', url: `/api/files/${a.id}`, payload: { pages: '1' } });
  await app.inject({ method: 'PATCH', url: `/api/files/${c.id}`, payload: { selected: false } });

  const res = await app.inject({ method: 'POST', url: '/api/preview', payload: {} });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^application\/pdf/);
  const doc = await PDFDocument.load(res.rawPayload);
  assert.equal(doc.getPageCount(), 1 + b.pageCount);
});

test('print with merge false prints each file separately', async () => {
  const { app, cups } = await setup();
  await uploadSample(app, 2);
  const res = await app.inject({
    method: 'POST',
    url: '/api/print',
    payload: { printer: 'office', merge: false, copies: 2, options: { Duplex: 'None' } },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().jobIds.length, 2);
  assert.equal(cups.calls.length, 2);
  assert.equal(cups.calls[0].copies, 2);
  assert.deepEqual(cups.calls[0].options, { Duplex: 'None' });
});

test('print reply names each job and gives its page count', async () => {
  const { app } = await setup();
  await uploadSample(app, 2);
  const res = await app.inject({
    method: 'POST',
    url: '/api/print',
    payload: { printer: 'office', merge: false, copies: 1, options: {} },
  });
  const { jobs, jobIds } = res.json();
  assert.deepEqual(jobs, [
    { jobId: jobIds[0], name: 'sample.pdf', pageCount: 2 },
    { jobId: jobIds[1], name: 'sample.pdf', pageCount: 2 },
  ]);
});

test('preview with merge off ignores imagesPerSheet', async () => {
  const { app } = await setup();
  const png = await fixture('sample.png');
  await upload(app, [png, png]);
  const res = await app.inject({
    method: 'POST',
    url: '/api/preview',
    payload: { merge: false, layout: { imagesPerSheet: 2 } },
  });
  assert.equal(res.statusCode, 200);
  const doc = await PDFDocument.load(res.rawPayload);
  assert.equal(doc.getPageCount(), 2);
});

test('print with merge off prints each image on its own full sheet', async () => {
  const { app, cups } = await setup();
  const png = await fixture('sample.png');
  await upload(app, [png, png]);
  const res = await app.inject({
    method: 'POST',
    url: '/api/print',
    payload: { printer: 'office', merge: false, layout: { imagesPerSheet: 2 } },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(cups.calls.length, 2);
  for (const call of cups.calls) {
    const doc = await PDFDocument.load(call.pdf);
    assert.equal(doc.getPageCount(), 1);
    // A wide image on its own sheet auto-orients to landscape; an N-up sheet would be portrait.
    const { width, height } = doc.getPage(0).getSize();
    assert.deepEqual([width, height], [842, 595]);
  }
});

test('print with default merge prints once', async () => {
  const { app, cups } = await setup();
  await uploadSample(app, 2);
  const res = await app.inject({ method: 'POST', url: '/api/print', payload: { printer: 'office' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().jobIds, ['office-1']);
  assert.equal(typeof res.json().historyId, 'string');
  assert.equal(cups.calls[0].copies, 1);
  const doc = await PDFDocument.load(cups.calls[0].pdf);
  assert.equal(doc.getPageCount(), 4);
});

test('print without selected files returns 400 nothing_selected', async () => {
  const { app } = await setup();
  const res = await app.inject({ method: 'POST', url: '/api/print', payload: { printer: 'office' } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'nothing_selected');
});

test('print with invalid copies returns 400 invalid_request', async () => {
  const { app } = await setup();
  const res = await app.inject({
    method: 'POST', url: '/api/print', payload: { printer: 'office', copies: 100 },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('cups failure returns 502 while files API keeps working', async () => {
  const cups = fakeCups();
  cups.printPdf = async () => {
    throw new CupsError('printer offline');
  };
  cups.listPrinters = async () => {
    throw new CupsError('printer offline');
  };
  const { app } = await setup({ cups });
  await uploadSample(app);

  const res = await app.inject({ method: 'POST', url: '/api/print', payload: { printer: 'office' } });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.json(), { code: 'cups_error', message: 'printer offline' });

  const printers = await app.inject('/api/printers');
  assert.equal(printers.statusCode, 502);
  assert.equal(printers.json().code, 'cups_error');

  assert.equal((await app.inject('/api/files')).statusCode, 200);
});

test('invalid print input returns 400 invalid_request', async () => {
  const cups = fakeCups();
  cups.printPdf = async () => {
    throw new InvalidInputError('invalid option');
  };
  const { app } = await setup({ cups });
  await uploadSample(app);

  const res = await app.inject({ method: 'POST', url: '/api/print', payload: { printer: 'office' } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { code: 'invalid_request', message: 'invalid option' });
});

test('print failure with merge false reports jobs already sent', async () => {
  const cups = fakeCups();
  const printOk = cups.printPdf;
  cups.printPdf = async (...args) => {
    if (cups.calls.length === 2) {
      throw new CupsError('printer offline');
    }
    return printOk(...args);
  };
  const { app } = await setup({ cups });
  await uploadSample(app, 3);

  const res = await app.inject({
    method: 'POST', url: '/api/print', payload: { printer: 'office', merge: false },
  });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.json(), {
    code: 'cups_error',
    message: 'printer offline (already sent: office-1, office-2)',
    jobIds: ['office-1', 'office-2'],
  });
});

test('unexpected print failure after accepted jobs still reports them', async () => {
  const cups = fakeCups();
  const printOk = cups.printPdf;
  cups.printPdf = async (...args) => {
    if (cups.calls.length === 1) {
      throw new Error('secret stack detail');
    }
    return printOk(...args);
  };
  const { app, history } = await setup({ cups });
  await uploadSample(app, 2);

  const res = await app.inject({
    method: 'POST', url: '/api/print', payload: { printer: 'office', merge: false },
  });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), {
    code: 'internal',
    message: 'Internal server error (already sent: office-1)',
    jobIds: ['office-1'],
  });
  assert.equal((await history.list()).entries.length, 1);
});

test('unexpected errors return 500 internal without details', async () => {
  const cups = fakeCups();
  cups.listPrinters = async () => {
    throw new Error('secret stack detail');
  };
  const { app } = await setup({ cups });
  const res = await app.inject('/api/printers');
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().code, 'internal');
  assert.doesNotMatch(res.body, /secret stack detail/);
});

async function seedHistory(history, dataDir, { name = 'sample.pdf', label = 'Office', jobCount = 1 } = {}) {
  const sourcePath = path.join(dataDir, 'seed-original');
  await fs.writeFile(sourcePath, 'original bytes');
  const jobs = [];
  for (let i = 0; i < jobCount; i++) {
    jobs.push({ cupsJobId: `office-${i + 1}`, fileIndexes: [0], pageCount: 1, pdf: Buffer.from(`%PDF-job-${i}`) });
  }
  return history.add({
    printer: { name: 'office', label },
    requester: { ip: '127.0.0.1', hostname: null, device: 'Unknown' },
    settings: {},
    files: [{ sourcePath, name, mime: 'application/pdf', size: 14, pageCount: 1, pages: '', image: null }],
    jobs,
  });
}

test('DELETE /api/files clears the queue', async () => {
  const { app } = await setup();
  await uploadSample(app, 2);
  const res = await app.inject({ method: 'DELETE', url: '/api/files' });
  assert.equal(res.statusCode, 204);
  assert.deepEqual((await app.inject('/api/files')).json(), []);
});

test('GET /api/history empty', async () => {
  const { app } = await setup();
  const res = await app.inject('/api/history');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { entries: [], totalBytes: 0 });
});

test('GET /api/history lists seeded entries', async () => {
  const { app, history, dataDir } = await setup();
  const entry = await seedHistory(history, dataDir);
  const res = await app.inject('/api/history');
  assert.equal(res.json().entries[0].id, entry.id);
  assert.equal(res.json().totalBytes, 14 + entry.jobs[0].size);
});

test('download original keeps a Polish filename', async () => {
  const { app, history, dataDir } = await setup();
  const entry = await seedHistory(history, dataDir, { name: 'Faktura żółć.docx' });
  const res = await app.inject(`/api/history/${entry.id}/files/0`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.body, 'original bytes');
  const disposition = res.headers['content-disposition'];
  assert.match(disposition, /^attachment; filename="Faktura ____\.docx"; /);
  assert.ok(disposition.includes("filename*=UTF-8''Faktura%20%C5%BC%C3%B3%C5%82%C4%87.docx"));
});

test('download job returns the PDF', async () => {
  const { app, history, dataDir } = await setup();
  const entry = await seedHistory(history, dataDir, { label: 'Biuro żółte', jobCount: 2 });
  const single = await seedHistory(history, dataDir, { label: 'Office' });

  const res = await app.inject(`/api/history/${entry.id}/jobs/1`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.body, '%PDF-job-1');
  assert.match(res.headers['content-disposition'], /filename="\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-Biuro____te-2\.pdf"/);

  const one = await app.inject(`/api/history/${single.id}/jobs/0`);
  assert.match(one.headers['content-disposition'], /filename="\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-Office\.pdf"/);
});

test('history download rejects bad ids and indexes', async () => {
  const { app, history, dataDir } = await setup();
  const entry = await seedHistory(history, dataDir);
  const urls = [
    '/api/history/..%2Fx/files/0',
    '/api/history/../x/files/0',
    `/api/history/${entry.id}/files/-1`,
    `/api/history/${entry.id}/files/99`,
    `/api/history/${entry.id}/files/abc`,
    `/api/history/${entry.id}/jobs/-1`,
    `/api/history/${entry.id}/jobs/99`,
    `/api/history/${entry.id}/jobs/abc`,
  ];
  for (const url of urls) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 404, url);
    assert.equal(res.json().code, 'not_found', url);
  }
});

test('DELETE history entry and all', async () => {
  const { app, history, dataDir } = await setup();
  const first = await seedHistory(history, dataDir);
  await seedHistory(history, dataDir);
  await seedHistory(history, dataDir);

  const one = await app.inject({ method: 'DELETE', url: `/api/history/${first.id}` });
  assert.equal(one.statusCode, 204);
  assert.equal((await app.inject('/api/history')).json().entries.length, 2);

  const missing = await app.inject({ method: 'DELETE', url: `/api/history/${first.id}` });
  assert.equal(missing.statusCode, 404);

  const all = await app.inject({ method: 'DELETE', url: '/api/history' });
  assert.equal(all.statusCode, 204);
  assert.deepEqual((await app.inject('/api/history')).json().entries, []);
});

test('history status maps missing jobs to archived', async () => {
  const { app, history, dataDir } = await setup();
  await seedHistory(history, dataDir, { jobCount: 2 });
  const res = await app.inject('/api/history/status');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    'office-1': { state: 'printing', message: 'warming up', pagesDone: 1 },
    'office-2': { state: 'archived', message: '', pagesDone: null },
  });
});

test('history status returns 502 when CUPS fails', async () => {
  const cups = fakeCups();
  cups.getJobStates = async () => {
    throw new CupsError('ipptool failed');
  };
  const { app, history, dataDir } = await setup({ cups });
  await seedHistory(history, dataDir);
  const res = await app.inject('/api/history/status');
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'cups_error');
});

const TEST_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0';

async function print(app, payload) {
  return app.inject({
    method: 'POST', url: '/api/print', headers: { 'user-agent': TEST_UA }, payload,
  });
}

async function queueIds(app) {
  return (await app.inject('/api/files')).json().map((e) => e.id);
}

function failOnCall(cups, callNumber) {
  const printOk = cups.printPdf;
  cups.printPdf = async (...args) => {
    if (cups.calls.length === callNumber - 1) {
      throw new CupsError('printer offline');
    }
    return printOk(...args);
  };
}

test('print moves printed files to history and empties them from the queue', async () => {
  const { app, history, dataDir } = await setup();
  const [a, b, c] = await uploadSample(app, 3);
  await app.inject({ method: 'PATCH', url: `/api/files/${a.id}`, payload: { pages: '1' } });
  await app.inject({ method: 'PATCH', url: `/api/files/${c.id}`, payload: { selected: false } });

  const res = await print(app, { printer: 'office' });
  assert.equal(res.statusCode, 200);
  const { jobIds, historyId } = res.json();
  assert.deepEqual(jobIds, ['office-1']);

  assert.deepEqual(await queueIds(app), [c.id]);
  const leftFiles = (await fs.readdir(path.join(dataDir, 'files'))).sort();
  assert.deepEqual(leftFiles, [`${c.id}.orig`, `${c.id}.pdf`]);

  const entry = await history.get(historyId);
  assert.deepEqual(entry.printer, { name: 'office', label: 'office' });
  assert.equal(entry.requester.device, 'Linux · Firefox');
  assert.equal(entry.requester.ip, '127.0.0.1');
  assert.deepEqual(entry.settings, {
    copies: 1,
    merge: true,
    layout: {
      paper: 'A4', orientation: 'auto', marginMm: 0, fit: true, imagesPerSheet: 1,
    },
    options: {},
  });
  assert.deepEqual(entry.files.map((f) => f.pages), ['1', '']);
  assert.equal(entry.jobs.length, 1);
  assert.deepEqual(entry.jobs[0].fileIndexes, [0, 1]);
  assert.equal(entry.jobs[0].cupsJobId, 'office-1');
  assert.equal(entry.jobs[0].pageCount, 1 + b.pageCount);
  assert.equal(entry.reprintOf, null);

  const original = await fs.readFile(await history.originalPath(historyId, 0));
  assert.deepEqual(original, await fs.readFile(new URL('sample.pdf', FIXTURES)));
});

test('print with merge off records one entry with two jobs', async () => {
  const { app, history } = await setup();
  await uploadSample(app, 2);

  const res = await print(app, { printer: 'office', merge: false, layout: { imagesPerSheet: 2 } });
  assert.equal(res.statusCode, 200);

  const { entries } = await history.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, res.json().historyId);
  assert.deepEqual(entries[0].jobs.map((j) => j.fileIndexes), [[0], [1]]);
  assert.deepEqual(entries[0].jobs.map((j) => j.cupsJobId), ['office-1', 'office-2']);
  assert.equal(entries[0].settings.layout.imagesPerSheet, 1);
  assert.deepEqual(await queueIds(app), []);
});

test('print keeps rejected files in the queue', async () => {
  const cups = fakeCups();
  failOnCall(cups, 2);
  const { app, history } = await setup({ cups });
  const [, b] = await uploadSample(app, 2);

  const res = await print(app, { printer: 'office', merge: false });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().code, 'cups_error');
  assert.deepEqual(res.json().jobIds, ['office-1']);

  const { entries } = await history.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].files.length, 1);
  assert.deepEqual(entries[0].jobs.map((j) => j.cupsJobId), ['office-1']);
  assert.deepEqual(await queueIds(app), [b.id]);
});

test('print succeeds when a queue file was deleted meanwhile', async () => {
  const cups = fakeCups();
  const { app, history, store } = await setup({ cups });
  const [, b] = await uploadSample(app, 2);
  const printOk = cups.printPdf;
  cups.printPdf = async (...args) => {
    await store.remove(b.id);
    return printOk(...args);
  };

  const res = await print(app, { printer: 'office' });
  assert.equal(res.statusCode, 200);
  const entry = await history.get(res.json().historyId);
  assert.equal(entry.files.length, 2);
  assert.deepEqual(await queueIds(app), []);
  const deletedOriginal = await fs.readFile(await history.originalPath(entry.id, 1));
  assert.deepEqual(deletedOriginal, await fs.readFile(new URL('sample.pdf', FIXTURES)));
});

test('print records history when the printer label lookup fails', async () => {
  const cups = fakeCups();
  cups.listPrinters = async () => {
    throw new CupsError('lpoptions failed');
  };
  const { app, history } = await setup({ cups });
  await uploadSample(app);

  const res = await print(app, { printer: 'office' });
  assert.equal(res.statusCode, 200);
  const entry = await history.get(res.json().historyId);
  assert.deepEqual(entry.printer, { name: 'office', label: 'office' });
});

test('print reports historyError when history cannot be written', async () => {
  const { app, history } = await setup();
  history.add = async () => {
    throw new Error('disk full');
  };
  const [a, b] = await uploadSample(app, 2);

  const res = await print(app, { printer: 'office' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    jobIds: ['office-1'],
    jobs: [{ jobId: 'office-1', name: 'sample.pdf, sample.pdf', pageCount: 4 }],
    historyId: null,
    historyError: true,
  });
  assert.deepEqual(await queueIds(app), [a.id, b.id]);
});

test('reprint sends stored job PDFs with stored settings', async () => {
  const { app, cups, history } = await setup();
  await uploadSample(app, 2);
  const printed = await print(app, {
    printer: 'office', merge: false, copies: 2, options: { Duplex: 'None' },
  });
  const { historyId } = printed.json();

  const res = await app.inject({
    method: 'POST', url: `/api/history/${historyId}/reprint`, headers: { 'user-agent': TEST_UA },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().jobIds, ['office-3', 'office-4']);

  const [first, second, ...reprinted] = cups.calls;
  assert.equal(reprinted.length, 2);
  assert.deepEqual(reprinted[0].pdf, first.pdf);
  assert.deepEqual(reprinted[1].pdf, second.pdf);
  for (const call of reprinted) {
    assert.equal(call.name, 'office');
    assert.equal(call.copies, 2);
    assert.deepEqual(call.options, { Duplex: 'None' });
  }

  const entry = await history.get(res.json().historyId);
  assert.equal(entry.reprintOf, historyId);
  assert.equal(entry.requester.device, 'Linux · Firefox');
  assert.equal(entry.files.length, 2);
  assert.deepEqual(entry.jobs.map((j) => j.fileIndexes), [[0], [1]]);
  assert.deepEqual(entry.settings, (await history.get(historyId)).settings);
  const original = await fs.readFile(await history.originalPath(entry.id, 1));
  assert.deepEqual(original, await fs.readFile(new URL('sample.pdf', FIXTURES)));
});

test('reprint of an unknown entry returns 404', async () => {
  const { app, cups } = await setup();
  const res = await app.inject({ method: 'POST', url: '/api/history/nope/reprint' });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'not_found');
  assert.equal(cups.calls.length, 0);
});

test('reprint to a removed printer returns 404 printer_missing and no new entry', async () => {
  const { app, cups, history } = await setup();
  await uploadSample(app);
  const { historyId } = (await print(app, { printer: 'office' })).json();
  cups.printerExists = async () => false;

  const res = await app.inject({ method: 'POST', url: `/api/history/${historyId}/reprint` });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'printer_missing');
  assert.equal(cups.calls.length, 1);
  assert.equal((await history.list()).entries.length, 1);
});

test('GET printer supplies, not shadowed by /:name routes', async () => {
  const { app } = await setup();
  const res = await app.inject('/api/printers/office/supplies');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    supplies: [{ name: 'Black Toner', type: 'toner', color: '#000000', level: 60, low: false }],
  });
});

test('GET supplies of an unknown printer is a 400', async () => {
  const { app } = await setup();
  const res = await app.inject('/api/printers/nope/supplies');
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'invalid_request');
});

test('print defaults: GET is empty at first, PUT merges one printer and drops unknown keys', async () => {
  const { app } = await setup();
  const first = await app.inject('/api/print/defaults');
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { printers: {} });

  const put = (printer, settings) => app.inject({ method: 'PUT', url: '/api/print/defaults', payload: { printer, settings } });
  const settings = {
    orientation: 'landscape', marginMm: 5, fit: false, imagesPerSheet: 4, copies: 3, junk: 1,
    optionValues: { Duplex: 'DuplexNoTumble', 'bad key!': 'x', PageSize: 7 },
  };
  assert.equal((await put('office', settings)).statusCode, 204);
  assert.equal((await put('other', { fit: true })).statusCode, 204);
  const second = await app.inject('/api/print/defaults');
  assert.deepEqual(second.json(), {
    printers: {
      office: {
        orientation: 'landscape', marginMm: 5, fit: false, imagesPerSheet: 4, optionValues: { Duplex: 'DuplexNoTumble' },
      },
      other: { fit: true },
    },
  });
});

test('print defaults: wrongly typed fields are dropped, a bad body is 400 invalid_request', async () => {
  const { app } = await setup();
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/print/defaults', payload });
  assert.equal((await put({ printer: 'p', settings: { orientation: 'sideways', marginMm: 99, fit: 'yes', imagesPerSheet: 3 } })).statusCode, 204);
  assert.deepEqual((await app.inject('/api/print/defaults')).json(), { printers: { p: {} } });
  for (const payload of [{}, { printer: 'p' }, { printer: '', settings: {} }, { printer: 'p', settings: [] }]) {
    const res = await put(payload);
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.equal(res.json().code, 'invalid_request');
  }
});

test('PUT /api/print/defaults rejects an oversized body', async () => {
  const { app } = await setup();
  const payload = { printer: 'p', settings: { optionValues: { A: 'x'.repeat(70 * 1024) } } };
  const res = await app.inject({ method: 'PUT', url: '/api/print/defaults', payload });
  assert.equal(res.statusCode, 413);
});
