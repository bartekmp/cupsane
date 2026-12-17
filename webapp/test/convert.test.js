import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import {
  toPdf,
  UnsupportedTypeError,
  ConversionError,
  PasswordRequiredError,
  PasswordWrongError,
  MAX_IMAGE_PIXELS,
} from '../src/convert.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const SOFFICE_BIN = process.env.SOFFICE_BIN || 'soffice';
const hasQpdf = spawnSync('qpdf', ['--version']).status === 0;
const hasSoffice = spawnSync(SOFFICE_BIN, ['--version']).status === 0;

function fixture(name) {
  return fs.readFile(path.join(FIXTURES, name));
}

test('pdf passes through with its page count', async () => {
  const result = await toPdf(await fixture('sample.pdf'), 'sample.pdf');
  assert.equal(result.pageCount, 2);
  assert.ok(Buffer.isBuffer(result.pdf));
});

test('png becomes a single-page pdf', async () => {
  const result = await toPdf(await fixture('sample.png'), 'sample.PNG');
  assert.equal(result.pageCount, 1);
  assert.equal(result.pdf.subarray(0, 4).toString(), '%PDF');
});

test('jpg becomes a single-page pdf', async () => {
  const result = await toPdf(await fixture('sample.jpg'), 'sample.jpg');
  assert.equal(result.pageCount, 1);
});

test('jpg with EXIF orientation 6 becomes a portrait page', async () => {
  const result = await toPdf(await fixture('sample-rotated.jpg'), 'photo.jpg');
  const doc = await PDFDocument.load(result.pdf);
  const { width, height } = doc.getPage(0).getSize();
  assert.ok(width < height, `expected portrait, got ${width}x${height}`);
});

// Tiny PNG whose IHDR claims huge dimensions; IDAT holds just one row.
function pngHeader(width, height) {
  function chunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeAndData = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(typeAndData));
    return Buffer.concat([length, typeAndData, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const oneRow = zlib.deflateSync(Buffer.alloc(width + 1));
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', oneRow),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('image above MAX_IMAGE_PIXELS rejects with ConversionError', async () => {
  assert.ok(20000 * 20000 > MAX_IMAGE_PIXELS);
  await assert.rejects(toPdf(pngHeader(20000, 20000), 'bomb.png'), (err) => {
    assert.ok(err instanceof ConversionError);
    assert.match(err.message, /too large/);
    return true;
  });
});

test('corrupt pdf rejects with ConversionError', async () => {
  await assert.rejects(toPdf(await fixture('garbage.pdf'), 'garbage.pdf'), ConversionError);
});

test('unknown extension rejects with UnsupportedTypeError', async () => {
  await assert.rejects(toPdf(Buffer.from('MZ'), 'x.exe'), UnsupportedTypeError);
});

test('txt is converted via soffice', { skip: !hasSoffice }, async () => {
  const result = await toPdf(await fixture('sample.txt'), 'sample.txt');
  assert.ok(result.pageCount >= 1);
});

test('two docx converted concurrently both succeed', { skip: !hasSoffice }, async () => {
  const docx = await fixture('sample.docx');
  const results = await Promise.all([toPdf(docx, 'a.docx'), toPdf(docx, 'b.docx')]);
  for (const result of results) {
    assert.ok(result.pageCount >= 1);
  }
});

test('xlsx is converted via soffice', { skip: !hasSoffice }, async () => {
  const result = await toPdf(await fixture('sample.xlsx'), 'sample.xlsx');
  assert.ok(result.pageCount >= 1);
});

test('pptx is converted via soffice, one page per slide', { skip: !hasSoffice }, async () => {
  const result = await toPdf(await fixture('sample.pptx'), 'sample.pptx');
  assert.equal(result.pageCount, 2);
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('soffice timeout kills the whole process group', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-fake-soffice-'));
  const pidFile = path.join(dir, 'sleep.pid');
  const fakeBin = path.join(dir, 'soffice');
  await fs.writeFile(fakeBin, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });

  const savedBin = process.env.SOFFICE_BIN;
  const savedTimeout = process.env.SOFFICE_TIMEOUT_MS;
  process.env.SOFFICE_BIN = fakeBin;
  process.env.SOFFICE_TIMEOUT_MS = '300';
  try {
    await assert.rejects(toPdf(Buffer.from('hello'), 'a.txt'), ConversionError);
  } finally {
    restoreEnv('SOFFICE_BIN', savedBin);
    restoreEnv('SOFFICE_TIMEOUT_MS', savedTimeout);
  }

  const sleepPid = Number(await fs.readFile(pidFile, 'utf8'));
  // The orphaned sleep may need a moment to be reaped by init.
  for (let i = 0; i < 20 && isAlive(sleepPid); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(isAlive(sleepPid), false);
  await fs.rm(dir, { recursive: true, force: true });
});

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

// Simulates a small Buffer from a shared pool (as multipart's toBuffer() can return):
// a view with a non-zero byteOffset into a larger ArrayBuffer.
async function pooledFixture(name) {
  const data = await fixture(name);
  const pooled = Buffer.concat([Buffer.alloc(16), data, Buffer.alloc(16)]).subarray(16, 16 + data.length);
  assert.notEqual(pooled.byteOffset, 0);
  return pooled;
}

test('pooled buffers convert (jpg, png, pdf)', async () => {
  assert.equal((await toPdf(await pooledFixture('sample.jpg'), 'a.jpg')).pageCount, 1);
  assert.equal((await toPdf(await pooledFixture('sample.png'), 'a.png')).pageCount, 1);
  const pdf = await toPdf(await pooledFixture('sample.pdf'), 'a.pdf');
  assert.equal(pdf.pageCount, 2);
  assert.equal(pdf.pdf.length, (await fixture('sample.pdf')).length);
});

function solidImage() {
  return sharp({ create: { width: 4, height: 4, channels: 3, background: '#808080' } });
}

test('toPdf of a PNG with density 300 returns image.dpi 300', async () => {
  const png = await solidImage().png().withMetadata({ density: 300 }).toBuffer();
  const result = await toPdf(png, 'photo.png');
  assert.deepEqual(result.image, { dpi: 300 });
});

test('toPdf of a PDF returns image null', async () => {
  const result = await toPdf(await fixture('sample.pdf'), 'sample.pdf');
  assert.equal(result.image, null);
});

test('toPdf of a JPEG without resolution info (reported as 72) returns image.dpi null', async () => {
  const jpg = await solidImage().jpeg().toBuffer();
  const result = await toPdf(jpg, 'photo.jpg');
  assert.deepEqual(result.image, { dpi: null });
});

test('toPdf of an image with density 72 returns image.dpi null', async () => {
  const png = await solidImage().png().withMetadata({ density: 72 }).toBuffer();
  const result = await toPdf(png, 'photo.png');
  assert.deepEqual(result.image, { dpi: null });
});

test('toPdf of a converted image keeps the original density', async () => {
  const tiff = await solidImage().tiff().withMetadata({ density: 150 }).toBuffer();
  const result = await toPdf(tiff, 'photo.tiff');
  assert.deepEqual(result.image, { dpi: 150 });
});

test('pdf encrypted with an empty user password is decrypted', { skip: !hasQpdf }, async () => {
  const result = await toPdf(await fixture('encrypted-empty.pdf'), 'receipt.pdf');
  assert.equal(result.pageCount, 2);
  const doc = await PDFDocument.load(new Uint8Array(result.pdf));
  assert.equal(doc.getPageCount(), 2);
});

test('pdf needing a user password asks for it', { skip: !hasQpdf }, async () => {
  await assert.rejects(
    toPdf(await fixture('encrypted-password.pdf'), 'locked.pdf'),
    (err) => err instanceof PasswordRequiredError && err instanceof ConversionError,
  );
});

test('wrong password is reported as such', { skip: !hasQpdf }, async () => {
  await assert.rejects(
    toPdf(await fixture('encrypted-password.pdf'), 'locked.pdf', 'nope'),
    (err) => err instanceof PasswordWrongError && !err.message.includes('nope'),
  );
});

test('right password decrypts the pdf', { skip: !hasQpdf }, async () => {
  const result = await toPdf(await fixture('encrypted-password.pdf'), 'locked.pdf', 'secret');
  assert.equal(result.pageCount, 2);
  const doc = await PDFDocument.load(new Uint8Array(result.pdf));
  assert.equal(doc.getPageCount(), 2);
});

test('qpdf exiting before it reads the password rejects with ConversionError and does not crash', async () => {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-qpdf-'));
  await fs.writeFile(path.join(binDir, 'qpdf'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}:${originalPath}`;
  try {
    // A password bigger than the pipe buffer makes the write to the dead child fail with EPIPE.
    await assert.rejects(
      toPdf(await fixture('encrypted-password.pdf'), 'locked.pdf', 'x'.repeat(1_000_000)),
      (err) => err instanceof ConversionError && !(err instanceof PasswordWrongError),
    );
  } finally {
    process.env.PATH = originalPath;
    await fs.rm(binDir, { recursive: true, force: true });
  }
});
