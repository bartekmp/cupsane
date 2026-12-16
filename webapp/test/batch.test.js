import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createBatch } from '../src/scan/batch.js';
import { DEFAULT_EDITS, InvalidEditError } from '../src/scan/render.js';
import { NotFoundError, OrderMismatchError } from '../src/store.js';

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-batch-'));
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function png(width, height) {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 200, b: 200 } } })
    .png()
    .toBuffer();
}

test('add two pages: list keeps order and dimensions', async () => {
  const batch = createBatch(await tmpDir());
  const first = await batch.add({ png: await png(40, 60), dpi: 300 });
  const second = await batch.add({ png: await png(80, 20), dpi: 150 });

  const pages = await batch.list();
  assert.deepEqual(pages.map((p) => p.id), [first.id, second.id]);
  assert.equal(pages[0].width, 40);
  assert.equal(pages[0].height, 60);
  assert.equal(pages[0].dpi, 300);
  assert.equal(pages[1].width, 80);
  assert.equal(pages[1].height, 20);
  assert.equal(pages[1].dpi, 150);
  assert.deepEqual(pages[0].edits, { ...DEFAULT_EDITS, filters: [] });
  assert.equal(typeof pages[0].createdAt, 'number');
});

test('add writes the raw PNG under rawPath', async () => {
  const dir = await tmpDir();
  const batch = createBatch(dir);
  const buffer = await png(10, 10);
  const page = await batch.add({ png: buffer, dpi: 300 });

  const rawPath = await batch.rawPath(page.id);
  assert.equal(rawPath, path.join(dir, `${page.id}.png`));
  assert.deepEqual(await fs.readFile(rawPath), buffer);
});

test('get returns the page; unknown id throws NotFoundError', async () => {
  const batch = createBatch(await tmpDir());
  const page = await batch.add({ png: await png(10, 10), dpi: 300 });

  assert.deepEqual(await batch.get(page.id), page);
  await assert.rejects(batch.get('nope'), NotFoundError);
});

test('rawPath for an unknown id throws NotFoundError', async () => {
  const batch = createBatch(await tmpDir());
  await assert.rejects(batch.rawPath('nope'), NotFoundError);
});

test('setEdits persists across a new createBatch(dir)', async () => {
  const dir = await tmpDir();
  const batch = createBatch(dir);
  const page = await batch.add({ png: await png(10, 10), dpi: 300 });

  await batch.setEdits(page.id, { rotate: 90, filters: ['threshold'] });

  const reopened = createBatch(dir);
  const stored = await reopened.get(page.id);
  assert.equal(stored.edits.rotate, 90);
  assert.deepEqual(stored.edits.filters, ['threshold']);
  assert.equal(stored.edits.flipH, false);
});

test('setEdits rejects invalid edits and unknown ids', async () => {
  const batch = createBatch(await tmpDir());
  const page = await batch.add({ png: await png(10, 10), dpi: 300 });

  await assert.rejects(batch.setEdits(page.id, { rotate: 45 }), InvalidEditError);
  await assert.rejects(batch.setEdits('nope', {}), NotFoundError);
});

test('reorder swaps pages', async () => {
  const batch = createBatch(await tmpDir());
  const a = await batch.add({ png: await png(10, 10), dpi: 300 });
  const b = await batch.add({ png: await png(10, 10), dpi: 300 });

  await batch.reorder([b.id, a.id]);

  assert.deepEqual((await batch.list()).map((p) => p.id), [b.id, a.id]);
});

test('reorder with a missing id throws OrderMismatchError', async () => {
  const batch = createBatch(await tmpDir());
  const a = await batch.add({ png: await png(10, 10), dpi: 300 });
  await batch.add({ png: await png(10, 10), dpi: 300 });

  await assert.rejects(batch.reorder([a.id]), OrderMismatchError);
  await assert.rejects(batch.reorder([a.id, 'nope']), OrderMismatchError);
});

test('remove deletes the PNG and the index entry', async () => {
  const batch = createBatch(await tmpDir());
  const page = await batch.add({ png: await png(10, 10), dpi: 300 });
  const pngPath = await batch.rawPath(page.id);

  await batch.remove(page.id);

  assert.equal(await exists(pngPath), false);
  assert.deepEqual(await batch.list(), []);
  await assert.rejects(batch.remove(page.id), NotFoundError);
});

test('removeMany removes listed pages and ignores unknown ids', async () => {
  const dir = await tmpDir();
  const batch = createBatch(dir);
  const a = await batch.add({ png: await png(10, 10), dpi: 300 });
  const b = await batch.add({ png: await png(10, 10), dpi: 300 });
  const aPath = await batch.rawPath(a.id);

  await batch.removeMany([a.id, 'unknown']);

  assert.deepEqual((await batch.list()).map((p) => p.id), [b.id]);
  assert.equal(await exists(aPath), false);
  assert.equal(await exists(await batch.rawPath(b.id)), true);
});

test('clear empties index and files', async () => {
  const dir = await tmpDir();
  const batch = createBatch(dir);
  await batch.add({ png: await png(10, 10), dpi: 300 });
  await batch.add({ png: await png(10, 10), dpi: 300 });

  await batch.clear();

  assert.deepEqual(await batch.list(), []);
  const pngs = (await fs.readdir(dir)).filter((name) => name.endsWith('.png'));
  assert.deepEqual(pngs, []);
});

test('concurrent add x5 keeps all 5 pages', async () => {
  const batch = createBatch(await tmpDir());
  const buffer = await png(10, 10);

  await Promise.all([1, 2, 3, 4, 5].map(() => batch.add({ png: buffer, dpi: 300 })));

  assert.equal((await batch.list()).length, 5);
});
