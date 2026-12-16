import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, degrees } from 'pdf-lib';
import {
  parsePageRanges,
  RangeSpecError,
  PAPER_SIZES,
  computePlacement,
  placeImage,
  sheetCells,
  buildJobPdf,
} from '../src/job.js';

const A4_LAYOUT = { paper: 'A4', orientation: 'auto', marginMm: 0, fit: false };

async function makePdf(pageSizes, rotation = 0) {
  const doc = await PDFDocument.create();
  for (const size of pageSizes) {
    const page = doc.addPage(size);
    page.drawRectangle({ x: 10, y: 10, width: 20, height: 20 });
    page.setRotation(degrees(rotation));
  }
  return Buffer.from(await doc.save());
}

async function pageSizes(pdfBuffer) {
  const doc = await PDFDocument.load(pdfBuffer);
  return doc.getPages().map((page) => {
    const { width, height } = page.getSize();
    return [width, height];
  });
}

test('parsePageRanges selects ranges and single pages', () => {
  assert.deepEqual(parsePageRanges('1-3,5', 6), [0, 1, 2, 4]);
});

test('parsePageRanges with empty spec selects all pages', () => {
  assert.deepEqual(parsePageRanges('', 3), [0, 1, 2]);
});

test('parsePageRanges tolerates whitespace and keeps order and duplicates', () => {
  assert.deepEqual(parsePageRanges(' 1 - 3 , 5 ', 6), [0, 1, 2, 4]);
  assert.deepEqual(parsePageRanges('3,1,1', 3), [2, 0, 0]);
});

test('parsePageRanges rejects invalid specs naming the bad token', () => {
  for (const spec of ['3-1', '0', '7', 'abc', '1,', '1-', '2-9']) {
    assert.throws(
      () => parsePageRanges(spec, 5),
      (err) => err instanceof RangeSpecError,
      `expected RangeSpecError for "${spec}"`,
    );
  }
  assert.throws(() => parsePageRanges('1,abc', 5), /abc/);
});

test('PAPER_SIZES has the agreed sizes', () => {
  assert.deepEqual(PAPER_SIZES, {
    A3: [842, 1191],
    A4: [595, 842],
    A5: [420, 595],
    B5: [499, 709],
    Letter: [612, 792],
    Legal: [612, 1008],
  });
});

test('computePlacement fits Letter onto A4 without upscaling', () => {
  const p = computePlacement(612, 792, A4_LAYOUT);
  assert.equal(p.pageW, 595);
  assert.equal(p.pageH, 842);
  assert.ok(p.scale <= 1);
  assert.ok(p.x >= 0 && p.y >= 0);
  assert.ok(p.x + 612 * p.scale <= 595 + 1e-9);
  assert.ok(p.y + 792 * p.scale <= 842 + 1e-9);
});

test('computePlacement upscales tiny source when fit is on, centered in margin box', () => {
  const layout = { paper: 'A4', orientation: 'auto', marginMm: 10, fit: true };
  const p = computePlacement(100, 100, layout);
  const margin = (10 * 72) / 25.4;
  assert.ok(p.scale > 1);
  assert.ok(Math.abs(p.scale - (595 - 2 * margin) / 100) < 1e-9);
  assert.ok(Math.abs(p.x - margin) < 1e-9);
  assert.ok(Math.abs(p.y + (100 * p.scale) / 2 - 842 / 2) < 1e-9);
});

test('computePlacement does not upscale when fit is off', () => {
  const p = computePlacement(100, 100, A4_LAYOUT);
  assert.equal(p.scale, 1);
  assert.equal(p.x, (595 - 100) / 2);
  assert.equal(p.y, (842 - 100) / 2);
});

test('computePlacement orientation handling', () => {
  assert.deepEqual(
    [computePlacement(842, 595, A4_LAYOUT).pageW, computePlacement(842, 595, A4_LAYOUT).pageH],
    [842, 595],
  );
  const landscape = computePlacement(100, 200, { ...A4_LAYOUT, orientation: 'landscape' });
  assert.deepEqual([landscape.pageW, landscape.pageH], [842, 595]);
  const portrait = computePlacement(200, 100, { ...A4_LAYOUT, orientation: 'portrait' });
  assert.deepEqual([portrait.pageW, portrait.pageH], [595, 842]);
});

test('computePlacement falls back to A4 for unknown paper', () => {
  const p = computePlacement(100, 100, { ...A4_LAYOUT, paper: 'Tabloid' });
  assert.deepEqual([p.pageW, p.pageH], [595, 842]);
});

test('buildJobPdf concatenates selected pages from all sources', async () => {
  const three = await makePdf([[595, 842], [595, 842], [595, 842]]);
  const two = await makePdf([[595, 842], [595, 842]]);
  const out = await buildJobPdf(
    [{ pdf: three, pages: '2-3' }, { pdf: two, pages: '' }],
    A4_LAYOUT,
  );
  assert.ok(Buffer.isBuffer(out));
  assert.equal((await pageSizes(out)).length, 4);
});

test('buildJobPdf auto-orients a landscape source to landscape A4', async () => {
  const src = await makePdf([[842, 595]]);
  const out = await buildJobPdf([{ pdf: src, pages: '' }], A4_LAYOUT);
  assert.deepEqual(await pageSizes(out), [[842, 595]]);
});

test('buildJobPdf puts Letter on portrait A4', async () => {
  const src = await makePdf([[612, 792]]);
  const out = await buildJobPdf([{ pdf: src, pages: '' }], A4_LAYOUT);
  assert.deepEqual(await pageSizes(out), [[595, 842]]);
});

test('buildJobPdf treats a 90-degree rotated portrait page as landscape', async () => {
  const src = await makePdf([[595, 842]], 90);
  const out = await buildJobPdf([{ pdf: src, pages: '' }], A4_LAYOUT);
  assert.deepEqual(await pageSizes(out), [[842, 595]]);
});

test('buildJobPdf keeps blank source pages without content stream', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const src = Buffer.from(await doc.save());
  const out = await buildJobPdf([{ pdf: src, pages: '' }], A4_LAYOUT);
  assert.deepEqual(await pageSizes(out), [[595, 842]]);
});

test('buildJobPdf propagates RangeSpecError', async () => {
  const src = await makePdf([[595, 842]]);
  await assert.rejects(
    buildJobPdf([{ pdf: src, pages: '2' }], A4_LAYOUT),
    RangeSpecError,
  );
});

const BOX = { x: 0, y: 0, width: 100, height: 100 };
const IMAGE = { dpi: null, placement: 'fit', position: 'center', widthMm: null };

function imageSource(width, height, image = {}) {
  return makePdf([[width, height]]).then((pdf) => ({
    pdf,
    pages: '',
    image: { ...IMAGE, ...image },
  }));
}

// Composes the `cm` matrices drawn before each XObject on page 0 and returns
// the drawn rect of each, given the XObject's own size (no rotation expected).
async function drawnRects(pdfBuffer, xobjectW, xobjectH) {
  const doc = await PDFDocument.load(pdfBuffer);
  const contents = doc.getPage(0).node.Contents();
  const streams = contents instanceof PDFArray
    ? contents.asArray().map((ref) => doc.context.lookup(ref))
    : [contents];
  const text = streams
    .map((stream) => zlib.inflateSync(Buffer.from(stream.contents)).toString())
    .join('\n');

  const rects = [];
  let sx = 1;
  let sy = 1;
  let tx = 0;
  let ty = 0;
  for (const line of text.split('\n')) {
    const cm = line.match(/^(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm$/);
    if (cm) {
      const [a, , , d, e, f] = cm.slice(1).map(Number);
      tx += sx * e;
      ty += sy * f;
      sx *= a;
      sy *= d;
    } else if (line.endsWith(' Do')) {
      rects.push({ x: tx, y: ty, width: xobjectW * sx, height: xobjectH * sy });
    } else if (line === 'Q') {
      sx = 1;
      sy = 1;
      tx = 0;
      ty = 0;
    }
  }
  return rects;
}

test('placeImage fit keeps aspect inside the box', () => {
  const r = placeImage(200, 100, BOX, IMAGE);
  assert.deepEqual(r, { x: 0, y: 25, width: 100, height: 50, clip: false });
});

test('placeImage fill covers the box and clips', () => {
  const r = placeImage(200, 100, BOX, { ...IMAGE, placement: 'fill' });
  assert.equal(r.width, 200);
  assert.equal(r.height, 100);
  assert.equal(r.clip, true);
});

test('placeImage stretch fills the box', () => {
  const r = placeImage(200, 100, BOX, { ...IMAGE, placement: 'stretch' });
  assert.deepEqual(r, { x: 0, y: 0, width: 100, height: 100, clip: false });
});

test('placeImage actual uses DPI and defaults to 300', () => {
  const box = { x: 0, y: 0, width: 595, height: 842 };
  const at150 = placeImage(300, 300, box, { ...IMAGE, placement: 'actual', dpi: 150 });
  assert.equal(at150.width, 144);
  assert.equal(at150.height, 144);
  const unknown = placeImage(300, 300, box, { ...IMAGE, placement: 'actual', dpi: null });
  assert.equal(unknown.width, 72);
  assert.equal(unknown.height, 72);
});

test('placeImage width uses millimetres and keeps aspect', () => {
  const r = placeImage(100, 50, BOX, { ...IMAGE, placement: 'width', widthMm: 25.4 });
  assert.ok(Math.abs(r.width - 72) < 1e-9);
  assert.ok(Math.abs(r.height - 36) < 1e-9);
});

test('placeImage width with no widthMm uses 100 mm', () => {
  const box = { x: 0, y: 0, width: 595, height: 842 };
  const r = placeImage(100, 50, box, { ...IMAGE, placement: 'width', widthMm: null });
  assert.ok(Math.abs(r.width - (100 * 72) / 25.4) < 1e-9);
});

test('placeImage top-left anchors to the box top-left corner', () => {
  const box = { x: 10, y: 20, width: 100, height: 100 };
  const r = placeImage(200, 100, box, { ...IMAGE, position: 'top-left' });
  assert.equal(r.x, 10);
  assert.equal(r.y, 20 + 100 - 50);
});

test('sheetCells splits portrait A4 into two stacked cells with a 5 mm gap', () => {
  const gap = (5 * 72) / 25.4;
  const [first, second] = sheetCells(595, 842, 0, 2);
  assert.equal(first.width, 595);
  assert.equal(second.width, 595);
  assert.ok(Math.abs(first.height - second.height) < 1e-9);
  assert.ok(Math.abs(first.height + second.height + gap - 842) < 1e-9);
  assert.ok(first.y > second.y);
  assert.ok(Math.abs(first.y + first.height - 842) < 1e-9);
  assert.equal(second.y, 0);
});

test('sheetCells 4 gives a 2x2 grid in reading order', () => {
  const gap = (5 * 72) / 25.4;
  const cells = sheetCells(595, 842, 0, 4);
  assert.equal(cells.length, 4);
  const [topLeft, topRight, bottomLeft, bottomRight] = cells;
  assert.equal(topLeft.x, 0);
  assert.equal(bottomLeft.x, 0);
  assert.ok(Math.abs(topRight.x - (topLeft.width + gap)) < 1e-9);
  assert.equal(bottomRight.x, topRight.x);
  assert.equal(topLeft.y, topRight.y);
  assert.equal(bottomLeft.y, 0);
  assert.equal(bottomRight.y, 0);
  assert.ok(topLeft.y > bottomLeft.y);
});

test('buildJobPdf puts four images on one page with imagesPerSheet 4', async () => {
  const sources = await Promise.all([1, 2, 3, 4].map(() => imageSource(200, 100)));
  const out = await buildJobPdf(sources, { ...A4_LAYOUT, imagesPerSheet: 4 });
  assert.deepEqual(await pageSizes(out), [[595, 842]]);
  assert.equal((await drawnRects(out, 200, 100)).length, 4);
});

test('buildJobPdf starts a new sheet after a document page', async () => {
  const doc = { pdf: await makePdf([[595, 842]]), pages: '', image: null };
  const sources = [await imageSource(200, 100), doc, await imageSource(200, 100)];
  const out = await buildJobPdf(sources, { ...A4_LAYOUT, imagesPerSheet: 2 });
  assert.equal((await pageSizes(out)).length, 3);
});

test('buildJobPdf ignores fit for images', async () => {
  const source = await imageSource(300, 300, { placement: 'actual', dpi: 150 });
  const out = await buildJobPdf([source], { ...A4_LAYOUT, fit: true });
  const [rect] = await drawnRects(out, 300, 300);
  const expected = placeImage(300, 300, { x: 0, y: 0, width: 595, height: 842 }, source.image);
  assert.ok(Math.abs(rect.width - 144) < 1e-6);
  assert.ok(Math.abs(rect.height - 144) < 1e-6);
  assert.ok(Math.abs(rect.x - expected.x) < 1e-6);
  assert.ok(Math.abs(rect.y - expected.y) < 1e-6);
});

test('buildJobPdf clips an image that overflows its box', async () => {
  const source = await imageSource(200, 100, { placement: 'fill' });
  const out = await buildJobPdf([source], { ...A4_LAYOUT, orientation: 'portrait' });
  const doc = await PDFDocument.load(out);
  const contents = doc.getPage(0).node.Contents();
  const stream = contents instanceof PDFArray ? doc.context.lookup(contents.get(0)) : contents;
  const text = zlib.inflateSync(Buffer.from(stream.contents)).toString();
  // The draw has its own q/Q; the second Q restores the state saved before the clip.
  assert.match(text, /q\n[^\n]* re\nW\nn\n[\s\S]*Do\nQ\nQ/);
});
