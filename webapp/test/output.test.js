import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import {
  FORMATS, JPEG_QUALITY, InvalidFormatError, OcrUnavailableError, hasTesseract, buildOutputs,
  checkOutputRequest,
} from '../src/scan/output.js';

const hasTesseractBin = spawnSync('tesseract', ['--version']).status === 0;

async function a4Page() {
  const png = await sharp({
    create: { width: 2480, height: 3508, channels: 3, background: { r: 200, g: 180, b: 160 } },
  }).png().toBuffer();
  return { png, dpi: 300 };
}

// Noisy page, so JPEG quality presets produce clearly different sizes.
async function noisyPage() {
  const width = 400;
  const height = 300;
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < data.length; i++) {
    data[i] = (i * 7919) % 251;
  }
  const png = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return { png, dpi: 300 };
}

async function textPage() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2480" height="600">
    <rect width="100%" height="100%" fill="white"/>
    <text x="150" y="380" font-family="DejaVu Sans" font-size="200" fill="black">HELLO 123</text>
  </svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return { png, dpi: 300 };
}

test('exports formats and jpeg quality presets', () => {
  assert.deepEqual(FORMATS, {
    pdf: ['high', 'medium', 'low', 'lossless'],
    jpeg: ['high', 'medium', 'low'],
    png: [],
    tiff: ['none', 'lzw'],
    'pdf-ocr': [],
    txt: [],
  });
  assert.deepEqual(JPEG_QUALITY, { high: 92, medium: 80, low: 60 });
});

test('pdf: two A4 pages at 300 dpi become one A4-sized PDF', async () => {
  const pages = [await a4Page(), await a4Page()];
  const outputs = await buildOutputs(pages, { format: 'pdf', quality: 'high' });
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].ext, 'pdf');
  assert.equal(outputs[0].mime, 'application/pdf');
  assert.equal(outputs[0].pageCount, 2);

  const doc = await PDFDocument.load(new Uint8Array(outputs[0].buffer));
  assert.equal(doc.getPageCount(), 2);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    assert.ok(Math.abs(width - 595) <= 1, `width ${width}`);
    assert.ok(Math.abs(height - 842) <= 1, `height ${height}`);
  }
});

test('pdf lossless and missing quality both work', async () => {
  const page = await noisyPage();
  const lossless = await buildOutputs([page], { format: 'pdf', quality: 'lossless' });
  const defaulted = await buildOutputs([page], { format: 'pdf' });
  assert.equal((await PDFDocument.load(new Uint8Array(lossless[0].buffer))).getPageCount(), 1);
  assert.equal((await PDFDocument.load(new Uint8Array(defaulted[0].buffer))).getPageCount(), 1);
});

test('jpeg: low is smaller than high, one output per page', async () => {
  const page = await noisyPage();
  const [high] = await buildOutputs([page], { format: 'jpeg', quality: 'high' });
  const [low] = await buildOutputs([page], { format: 'jpeg', quality: 'low' });
  assert.ok(low.buffer.length < high.buffer.length, `${low.buffer.length} < ${high.buffer.length}`);

  const outputs = await buildOutputs([page, page], { format: 'jpeg', quality: 'medium' });
  assert.equal(outputs.length, 2);
  for (const output of outputs) {
    assert.equal(output.ext, 'jpg');
    assert.equal(output.mime, 'image/jpeg');
    assert.equal(output.pageCount, 1);
    assert.equal((await sharp(output.buffer).metadata()).format, 'jpeg');
  }
});

test('png: one output per page', async () => {
  const page = await noisyPage();
  const outputs = await buildOutputs([page, page], { format: 'png' });
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].ext, 'png');
  assert.equal(outputs[0].mime, 'image/png');
  assert.equal((await sharp(outputs[0].buffer).metadata()).format, 'png');
});

test('tiff lzw decodes with sharp', async () => {
  const [output] = await buildOutputs([await noisyPage()], { format: 'tiff', quality: 'lzw' });
  assert.equal(output.ext, 'tif');
  assert.equal(output.mime, 'image/tiff');
  const meta = await sharp(output.buffer).metadata();
  assert.equal(meta.format, 'tiff');
  assert.equal(meta.width, 400);
});

test('unknown format or quality is rejected', async () => {
  const pages = [await noisyPage()];
  await assert.rejects(buildOutputs(pages, { format: 'gif' }), InvalidFormatError);
  await assert.rejects(buildOutputs(pages, { format: 'pdf', quality: 'ultra' }), InvalidFormatError);
  await assert.rejects(buildOutputs(pages, { format: 'png', quality: 'high' }), InvalidFormatError);
});

test('OCR formats without tesseract are rejected', async () => {
  const pages = [await noisyPage()];
  await assert.rejects(
    buildOutputs(pages, { format: 'pdf-ocr', ocrLang: 'eng', ocrAvailable: false }),
    OcrUnavailableError,
  );
  await assert.rejects(
    buildOutputs(pages, { format: 'txt', ocrLang: 'eng', ocrAvailable: false }),
    OcrUnavailableError,
  );
});

test('checkOutputRequest validates format, quality and OCR without pages', () => {
  assert.equal(checkOutputRequest({ format: 'pdf' }), 'high');
  assert.equal(checkOutputRequest({ format: 'tiff', quality: 'lzw' }), 'lzw');
  assert.throws(() => checkOutputRequest({ format: 'gif' }), InvalidFormatError);
  assert.throws(() => checkOutputRequest({ format: 'png', quality: 'high' }), InvalidFormatError);
  assert.throws(() => checkOutputRequest({ format: 'txt', ocrAvailable: false }), OcrUnavailableError);
  assert.equal(checkOutputRequest({ format: 'txt', ocrAvailable: true }), undefined);
});

test('hasTesseract matches the binary on this host', async () => {
  assert.equal(await hasTesseract(), hasTesseractBin);
});

test('txt OCR reads rendered text', { skip: !hasTesseractBin }, async () => {
  const outputs = await buildOutputs([await textPage()], {
    format: 'txt', ocrLang: 'eng', ocrAvailable: true,
  });
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].ext, 'txt');
  assert.match(outputs[0].mime, /^text\/plain/);
  assert.match(outputs[0].buffer.toString('utf8'), /HELLO/);

  const page = await textPage();
  const [twoPages] = await buildOutputs([page, page], { format: 'txt', ocrLang: 'eng', ocrAvailable: true });
  const pageTexts = twoPages.buffer.toString('utf8').split('\f').filter((text) => text.trim());
  assert.equal(pageTexts.length, 2);
});

test('pdf-ocr yields one valid PDF for one or two pages', { skip: !hasTesseractBin }, async () => {
  const page = await textPage();
  const outputs = await buildOutputs([page], { format: 'pdf-ocr', ocrLang: 'eng', ocrAvailable: true });
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].ext, 'pdf');
  assert.equal(outputs[0].pageCount, 1);
  const doc = await PDFDocument.load(new Uint8Array(outputs[0].buffer));
  assert.equal(doc.getPageCount(), 1);

  const [twoPages] = await buildOutputs([page, page], { format: 'pdf-ocr', ocrLang: 'eng', ocrAvailable: true });
  assert.equal((await PDFDocument.load(new Uint8Array(twoPages.buffer))).getPageCount(), 2);
  assert.equal(twoPages.pageCount, 2);
});

test('pdf accepts 1-channel pages, lossy and lossless', async () => {
  const png = await sharp({
    create: { width: 300, height: 300, channels: 3, background: { r: 90, g: 90, b: 90 } },
  }).toColourspace('b-w').png().toBuffer();
  assert.equal((await sharp(png).metadata()).channels, 1);
  for (const quality of ['high', 'lossless']) {
    const [output] = await buildOutputs([{ png, dpi: 300 }], { format: 'pdf', quality });
    const doc = await PDFDocument.load(new Uint8Array(output.buffer));
    assert.equal(Math.round(doc.getPage(0).getSize().width), 72);
  }
});
