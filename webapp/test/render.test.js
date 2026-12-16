import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  DEFAULT_EDITS, FILTERS, InvalidEditError, validateEdits, renderPage,
} from '../src/scan/render.js';

const GREY = { r: 100, g: 100, b: 100 };

function solidPng(width, height, background = GREY) {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}

// Left half black, right half white.
async function halfBlackHalfWhitePng(width = 200, height = 100) {
  const whiteHalf = await sharp({
    create: { width: width / 2, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .composite([{ input: whiteHalf, left: width / 2, top: 0 }])
    .png()
    .toBuffer();
}

function edits(overrides) {
  return { ...DEFAULT_EDITS, ...overrides };
}

async function pixelAt(png, x, y) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return data[(y * info.width + x) * info.channels];
}

test('exports defaults and filter list', () => {
  assert.deepEqual(DEFAULT_EDITS, {
    rotate: 0, flipH: false, flipV: false, crop: null, brightness: 0, contrast: 0, filters: [],
  });
  assert.deepEqual(FILTERS, ['auto-level', 'auto-contrast', 'more-contrast', 'threshold', 'blur']);
});

test('rotate 90 swaps dimensions', async () => {
  const out = await renderPage(await solidPng(200, 100), edits({ rotate: 90 }));
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 100);
  assert.equal(meta.height, 200);
});

test('flipH mirrors left to right', async () => {
  const raw = await halfBlackHalfWhitePng();
  assert.equal(await pixelAt(raw, 0, 0), 0);
  const out = await renderPage(raw, edits({ flipH: true }));
  assert.equal(await pixelAt(out, 0, 0), 255);
});

test('crop uses fractions of the raw image', async () => {
  const out = await renderPage(await solidPng(200, 100), edits({
    crop: { x: 0, y: 0, width: 0.5, height: 1 },
  }));
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 100);
  assert.equal(meta.height, 100);
});

test('crop happens before rotate (raw coordinates)', async () => {
  // Keep the left (black) half, then rotate: result is all black.
  const out = await renderPage(await halfBlackHalfWhitePng(), edits({
    crop: { x: 0, y: 0, width: 0.5, height: 1 }, rotate: 90,
  }));
  const { channels } = await sharp(out).stats();
  assert.equal(channels[0].max, 0);
});

test('threshold yields only black and white', async () => {
  const gradient = await sharp(Buffer.from(Array.from({ length: 256 }, (_, i) => i)), {
    raw: { width: 256, height: 1, channels: 1 },
  }).png().toBuffer();
  const out = await renderPage(gradient, edits({ filters: ['threshold'] }));
  const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  for (const value of data) assert.ok(value === 0 || value === 255, `pixel ${value}`);
});

test('brightness raises the mean', async () => {
  const raw = await solidPng(50, 50);
  const out = await renderPage(raw, edits({ brightness: 50 }));
  const before = (await sharp(raw).stats()).channels[0].mean;
  const after = (await sharp(out).stats()).channels[0].mean;
  assert.ok(after > before, `${after} > ${before}`);
});

test('default edits leave pixels unchanged', async () => {
  const raw = await halfBlackHalfWhitePng();
  const out = await renderPage(raw, DEFAULT_EDITS);
  assert.equal(await pixelAt(out, 0, 0), 0);
  assert.equal(await pixelAt(out, 199, 0), 255);
});

test('maxDimension fits a 600 dpi A4 page', async () => {
  const raw = await sharp({
    create: { width: 4960, height: 7016, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).png({ compressionLevel: 1 }).toBuffer();
  const out = await renderPage(raw, DEFAULT_EDITS, { maxDimension: 320 });
  const meta = await sharp(out).metadata();
  assert.equal(Math.max(meta.width, meta.height), 320);
});

test('maxDimension with crop and rotate matches the full render scaled down', async () => {
  const raw = await halfBlackHalfWhitePng(4000, 2000);
  const pageEdits = edits({ crop: { x: 0.25, y: 0, width: 0.5, height: 1 }, rotate: 90, brightness: 10 });
  const thumb = await renderPage(raw, pageEdits, { maxDimension: 320 });
  const full = await renderPage(raw, pageEdits);
  const thumbMeta = await sharp(thumb).metadata();
  const fullMeta = await sharp(full).metadata();
  // Crop 2000x2000, rotated: still square, so 320x320.
  assert.equal(fullMeta.width, 2000);
  assert.equal(thumbMeta.width, 320);
  assert.equal(thumbMeta.height, 320);
  // Black on the left half before rotating is the top half after 90 degrees.
  assert.equal(await pixelAt(thumb, 160, 20), await pixelAt(full, 1000, 100));
  assert.equal(await pixelAt(thumb, 160, 300), await pixelAt(full, 1000, 1900));
});

test('maxDimension of a rotated 600 dpi A4 page fits the rotated shape', async () => {
  const raw = await sharp({
    create: { width: 4960, height: 7016, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).png({ compressionLevel: 1 }).toBuffer();
  const out = await renderPage(raw, edits({ rotate: 90, filters: ['auto-level'] }), { maxDimension: 320 });
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 320);
  assert.ok(meta.height < 320);
});

test('validateEdits merges defaults', () => {
  assert.deepEqual(validateEdits({}), DEFAULT_EDITS);
  assert.deepEqual(validateEdits({ rotate: 180, filters: ['blur'] }), edits({ rotate: 180, filters: ['blur'] }));
});

test('validateEdits rejects invalid edits', () => {
  const invalid = [
    { rotate: 45 },
    { filters: ['sepia'] },
    { filters: ['blur', 'blur'] },
    { crop: { x: 0.8, y: 0, width: 0.5, height: 1 } },
    { crop: { x: 0, y: 0, width: 0, height: 1 } },
    { brightness: 101 },
    { contrast: 1.5 },
    { flipH: 'yes' },
    { sepia: true },
    { toString: 1 },
    null,
  ];
  for (const input of invalid) {
    assert.throws(() => validateEdits(input), InvalidEditError, JSON.stringify(input));
  }
});

test('contrast keeps mid-grey and widens spread', async () => {
  const midGrey = await solidPng(50, 50, { r: 128, g: 128, b: 128 });
  const greyOut = await renderPage(midGrey, edits({ contrast: 50 }));
  const greyMean = (await sharp(greyOut).stats()).channels[0].mean;
  assert.ok(Math.abs(greyMean - 128) <= 2, `mean ${greyMean}`);

  const twoTone = await sharp({ create: { width: 100, height: 50, channels: 3, background: { r: 100, g: 100, b: 100 } } })
    .composite([{
      input: await solidPng(50, 50, { r: 156, g: 156, b: 156 }), left: 50, top: 0,
    }])
    .png()
    .toBuffer();
  const before = (await sharp(twoTone).stats()).channels[0];
  const out = await renderPage(twoTone, edits({ contrast: 50 }));
  const after = (await sharp(out).stats()).channels[0];
  assert.ok(after.max - after.min > before.max - before.min,
    `${after.max - after.min} > ${before.max - before.min}`);
});
