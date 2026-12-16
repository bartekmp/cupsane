import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLibrary, sanitizeName, InvalidNameError } from '../src/scan/library.js';
import { NotFoundError } from '../src/store.js';

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-library-'));
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function pdfEntry(name, bytes = 10) {
  return {
    name,
    ext: 'pdf',
    mime: 'application/pdf',
    buffer: Buffer.alloc(bytes, 1),
    pageCount: 2,
    thumbnail: Buffer.from('thumb'),
  };
}

test('add: entry is listed with size and metadata', async () => {
  const library = createLibrary(await tmpDir());
  const entry = await library.add(pdfEntry('Scan', 12));

  assert.equal(entry.name, 'Scan');
  assert.equal(entry.ext, 'pdf');
  assert.equal(entry.mime, 'application/pdf');
  assert.equal(entry.size, 12);
  assert.equal(entry.pageCount, 2);
  assert.equal(typeof entry.createdAt, 'number');

  const { entries } = await library.list();
  assert.deepEqual(entries, [entry]);
  assert.deepEqual(await library.get(entry.id), entry);
});

test('add: file and thumbnail are written to disk', async () => {
  const dir = await tmpDir();
  const library = createLibrary(dir);
  const entry = await library.add(pdfEntry('Scan'));

  const filePath = await library.filePath(entry.id);
  const thumbPath = await library.thumbnailPath(entry.id);
  assert.equal(filePath, path.join(dir, `${entry.id}.pdf`));
  assert.equal(thumbPath, path.join(dir, `${entry.id}.thumb.jpg`));
  assert.deepEqual(await fs.readFile(filePath), Buffer.alloc(10, 1));
  assert.deepEqual(await fs.readFile(thumbPath), Buffer.from('thumb'));
});

test('add without thumbnail: thumbnailPath throws NotFoundError', async () => {
  const dir = await tmpDir();
  const library = createLibrary(dir);
  const entry = await library.add({
    name: 'Text', ext: 'txt', mime: 'text/plain', buffer: Buffer.from('hello'), pageCount: 1,
  });

  assert.equal(await exists(path.join(dir, `${entry.id}.thumb.jpg`)), false);
  await assert.rejects(library.thumbnailPath(entry.id), NotFoundError);
});

test('add: name is sanitized, bad ext is rejected', async () => {
  const library = createLibrary(await tmpDir());
  const entry = await library.add(pdfEntry('a/b'));
  assert.equal(entry.name, 'ab');

  await assert.rejects(library.add({ ...pdfEntry('x'), ext: '../pdf' }));
  await assert.rejects(library.add(pdfEntry('   ')), InvalidNameError);
});

test('list: newest first, totalBytes sums file sizes', async () => {
  const library = createLibrary(await tmpDir());
  const first = await library.add(pdfEntry('First', 10));
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const second = await library.add(pdfEntry('Second', 25));

  const { entries, totalBytes } = await library.list();
  assert.deepEqual(entries.map((e) => e.id), [second.id, first.id]);
  assert.equal(totalBytes, 35);
});

test('rename: Polish letters kept, slash dropped', async () => {
  const library = createLibrary(await tmpDir());
  const entry = await library.add(pdfEntry('Scan'));

  const renamed = await library.rename(entry.id, 'Faktura / zażółć');
  assert.equal(renamed.name, 'Faktura zażółć');
  assert.equal((await library.get(entry.id)).name, 'Faktura zażółć');
});

test('rename: blank name throws InvalidNameError', async () => {
  const library = createLibrary(await tmpDir());
  const entry = await library.add(pdfEntry('Scan'));

  await assert.rejects(library.rename(entry.id, '  '), InvalidNameError);
  assert.equal((await library.get(entry.id)).name, 'Scan');
});

test('remove: deletes file and thumbnail', async () => {
  const dir = await tmpDir();
  const library = createLibrary(dir);
  const entry = await library.add(pdfEntry('Scan'));
  const filePath = await library.filePath(entry.id);
  const thumbPath = await library.thumbnailPath(entry.id);

  await library.remove(entry.id);

  assert.equal(await exists(filePath), false);
  assert.equal(await exists(thumbPath), false);
  assert.deepEqual((await library.list()).entries, []);
});

test('removeAll: empties the library and deletes files', async () => {
  const dir = await tmpDir();
  const library = createLibrary(dir);
  await library.add(pdfEntry('A'));
  await library.add(pdfEntry('B'));

  await library.removeAll();

  assert.deepEqual(await library.list(), { entries: [], totalBytes: 0 });
  assert.deepEqual(await fs.readdir(dir), ['index.json']);
});

test('unknown id: NotFoundError everywhere', async () => {
  const library = createLibrary(await tmpDir());
  await assert.rejects(library.get('nope'), NotFoundError);
  await assert.rejects(library.filePath('nope'), NotFoundError);
  await assert.rejects(library.thumbnailPath('nope'), NotFoundError);
  await assert.rejects(library.rename('nope', 'x'), NotFoundError);
  await assert.rejects(library.remove('nope'), NotFoundError);
});

test('survives re-open', async () => {
  const dir = await tmpDir();
  const entry = await createLibrary(dir).add(pdfEntry('Kept'));

  const reopened = createLibrary(dir);
  assert.deepEqual((await reopened.list()).entries, [entry]);
  assert.ok(await exists(await reopened.filePath(entry.id)));
});

test('sanitizeName: rules', () => {
  assert.equal(sanitizeName('a\\b:c/d'), 'abcd');
  assert.equal(sanitizeName('a\u0000b\u001fc\u007fd'), 'abcd');
  assert.equal(sanitizeName('  many   spaces\t here  '), 'many spaces here');
  assert.equal(sanitizeName('x'.repeat(200)).length, 120);
  assert.equal(sanitizeName('Zażółć gęślą jaźń'), 'Zażółć gęślą jaźń');
  assert.throws(() => sanitizeName(''), InvalidNameError);
  assert.throws(() => sanitizeName('/:\\'), InvalidNameError);
  assert.throws(() => sanitizeName(undefined), InvalidNameError);
});

test('sanitizeName: tab and newline become spaces', () => {
  assert.equal(sanitizeName('a\tb'), 'a b');
  assert.equal(sanitizeName('a\nb'), 'a b');
});

test('sanitizeName: truncation never splits an emoji', () => {
  const name = sanitizeName(`${'a'.repeat(119)}😀😀`);
  assert.equal(name, `${'a'.repeat(119)}😀`);
  assert.doesNotThrow(() => encodeURIComponent(name));
});
