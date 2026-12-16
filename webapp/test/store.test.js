import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createStore, NotFoundError, OrderMismatchError, InvalidImageSettingError,
} from '../src/store.js';

const HOUR = 60 * 60 * 1000;

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-store-'));
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function meta(name) {
  return { name, mime: 'application/pdf', size: 3, pageCount: 1 };
}

function imageMeta(name) {
  return { name, mime: 'image/png', size: 3, pageCount: 1, image: { dpi: 300 } };
}

test('add + list returns entry with defaults', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  const entry = await store.add(meta('a.pdf'), Buffer.from('orig'), Buffer.from('pdf'));

  assert.equal(entry.name, 'a.pdf');
  assert.equal(entry.selected, true);
  assert.equal(entry.pages, '');
  assert.equal(entry.pageCount, 1);
  assert.deepEqual(await store.list(), [entry]);
});

test('list on empty dataDir is empty', async () => {
  const store = createStore(await tmpDir());
  assert.deepEqual(await store.list(), []);
});

test('hostile name is stored under uuid path, name preserved', async () => {
  const root = await tmpDir();
  const dir = path.join(root, 'data');
  const store = createStore(dir);
  const name = '../../etc/passwd é.pdf';
  const entry = await store.add(meta(name), Buffer.from('orig'), Buffer.from('pdf'));

  assert.equal(entry.name, name);
  assert.match(entry.id, /^[0-9a-f-]{36}$/);
  assert.equal(store.pdfPath(entry.id), path.join(dir, 'files', `${entry.id}.pdf`));
  assert.equal(await fs.readFile(store.pdfPath(entry.id), 'utf8'), 'pdf');
  assert.deepEqual(await fs.readdir(root), ['data']);
  assert.deepEqual((await fs.readdir(path.join(dir, 'files'))).sort(),
    [`${entry.id}.orig`, `${entry.id}.pdf`]);
});

test('reorder changes list order; unknown id throws', async () => {
  const store = createStore(await tmpDir());
  const a = await store.add(meta('a'), Buffer.from('1'), Buffer.from('1'));
  const b = await store.add(meta('b'), Buffer.from('2'), Buffer.from('2'));

  const reordered = await store.reorder([b.id, a.id]);
  assert.deepEqual(reordered.map((e) => e.id), [b.id, a.id]);
  assert.deepEqual((await store.list()).map((e) => e.id), [b.id, a.id]);

  await assert.rejects(store.reorder([b.id, 'nope']), OrderMismatchError);
  await assert.rejects(store.reorder([b.id]), OrderMismatchError);
});

test('update changes fields; unknown id rejects with NotFoundError', async () => {
  const store = createStore(await tmpDir());
  const a = await store.add(meta('a'), Buffer.from('1'), Buffer.from('1'));

  const updated = await store.update(a.id, { selected: false, pages: '1-2' });
  assert.equal(updated.selected, false);
  assert.equal(updated.pages, '1-2');
  assert.deepEqual(await store.list(), [updated]);

  await assert.rejects(store.update('nope', { selected: false }), NotFoundError);
});

test('remove deletes both files and entry; unknown id throws', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  const a = await store.add(meta('a'), Buffer.from('1'), Buffer.from('1'));

  await store.remove(a.id);
  assert.deepEqual(await store.list(), []);
  assert.equal(await exists(path.join(dir, 'files', `${a.id}.pdf`)), false);
  assert.equal(await exists(path.join(dir, 'files', `${a.id}.orig`)), false);

  await assert.rejects(store.remove(a.id), NotFoundError);
});

test('sweep removes entries older than maxAge, keeps newer', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  const old = await store.add(meta('old'), Buffer.from('1'), Buffer.from('1'));
  const fresh = await store.add(meta('fresh'), Buffer.from('2'), Buffer.from('2'));
  const now = Date.now();

  const indexPath = path.join(dir, 'index.json');
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
  index[0].uploadedAt = now - 73 * HOUR;
  await fs.writeFile(indexPath, JSON.stringify(index));

  const removed = await store.sweep(72 * HOUR, now);
  assert.deepEqual(removed, [old.id]);
  assert.deepEqual((await store.list()).map((e) => e.id), [fresh.id]);
  assert.equal(await exists(store.pdfPath(old.id)), false);
});

test('10 concurrent adds are all persisted', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  const adds = [];
  for (let i = 0; i < 10; i++) {
    adds.push(store.add(meta(`f${i}`), Buffer.from('o'), Buffer.from('p')));
  }
  await Promise.all(adds);

  assert.equal((await store.list()).length, 10);
  const reopened = createStore(dir);
  assert.equal((await reopened.list()).length, 10);
});

test('add keeps image settings with defaults', async () => {
  const store = createStore(await tmpDir());
  const entry = await store.add(imageMeta('a.png'), Buffer.from('1'), Buffer.from('1'));
  assert.deepEqual(entry.image, { dpi: 300, placement: 'fit', position: 'center', widthMm: null });

  const doc = await store.add(meta('b.pdf'), Buffer.from('2'), Buffer.from('2'));
  assert.equal(doc.image, null);
});

test('update sets placement, position and widthMm on images', async () => {
  const store = createStore(await tmpDir());
  const a = await store.add(imageMeta('a.png'), Buffer.from('1'), Buffer.from('1'));

  const updated = await store.update(a.id, { placement: 'width', position: 'top-left', widthMm: 100 });
  assert.deepEqual(updated.image, { dpi: 300, placement: 'width', position: 'top-left', widthMm: 100 });
  assert.deepEqual(await store.list(), [updated]);
});

test('update rejects image settings on documents', async () => {
  const store = createStore(await tmpDir());
  const a = await store.add(meta('a.pdf'), Buffer.from('1'), Buffer.from('1'));
  await assert.rejects(store.update(a.id, { placement: 'fill' }), InvalidImageSettingError);
  await assert.rejects(store.update(a.id, { widthMm: null }), InvalidImageSettingError);
  assert.equal((await store.list())[0].image, null);
});

test('origPath points at the stored original', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  const a = await store.add(meta('a'), Buffer.from('orig'), Buffer.from('pdf'));
  assert.equal(store.origPath(a.id), path.join(dir, 'files', `${a.id}.orig`));
  assert.equal(await fs.readFile(store.origPath(a.id), 'utf8'), 'orig');
});

test('removeMany removes listed entries and ignores unknown ids', async () => {
  const store = createStore(await tmpDir());
  const a = await store.add(meta('a'), Buffer.from('1'), Buffer.from('1'));
  const b = await store.add(meta('b'), Buffer.from('2'), Buffer.from('2'));
  const c = await store.add(meta('c'), Buffer.from('3'), Buffer.from('3'));

  const removed = await store.removeMany([a.id, 'nope', c.id]);
  assert.deepEqual(removed, [a.id, c.id]);
  assert.deepEqual((await store.list()).map((e) => e.id), [b.id]);
  for (const id of [a.id, c.id]) {
    assert.equal(await exists(store.pdfPath(id)), false);
    assert.equal(await exists(store.origPath(id)), false);
  }
  assert.equal(await exists(store.pdfPath(b.id)), true);
});

test('clear removes every entry and its files', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.add(meta('a'), Buffer.from('1'), Buffer.from('1'));
  await store.add(meta('b'), Buffer.from('2'), Buffer.from('2'));

  assert.equal(await store.clear(), undefined);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await fs.readdir(path.join(dir, 'files')), []);
});
