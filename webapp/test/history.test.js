import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHistory } from '../src/history.js';
import { NotFoundError } from '../src/store.js';

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-history-'));
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function sourceFile(dir, name, content) {
  const p = path.join(dir, name);
  await fs.writeFile(p, content);
  return p;
}

const SETTINGS = {
  copies: 2, merge: true, layout: { imagesPerSheet: 1 }, options: { media: 'A4' },
};

async function addSample(history, srcDir, { reprintOf = null } = {}) {
  const imagePath = await sourceFile(srcDir, 'a.png', 'png-bytes');
  const pdfPath = await sourceFile(srcDir, 'b.pdf', 'pdf');
  return history.add({
    printer: 'office',
    requester: 'bob',
    settings: SETTINGS,
    files: [
      {
        name: 'a.png', mime: 'image/png', size: 9, pageCount: 1, pages: '',
        image: { dpi: 300, placement: 'fit', position: 'center', widthMm: null },
        sourcePath: imagePath,
      },
      {
        name: 'b.pdf', mime: 'application/pdf', size: 3, pageCount: 2, pages: '1',
        image: null, sourcePath: pdfPath,
      },
    ],
    jobs: [{ cupsJobId: 42, fileIndexes: [0, 1], pageCount: 2, pdf: Buffer.from('job-pdf') }],
    reprintOf,
  });
}

test('add copies originals and writes job PDFs', async () => {
  const dir = await tmpDir();
  const srcDir = await tmpDir();
  const history = createHistory(dir);
  const entry = await addSample(history, srcDir);

  assert.equal(typeof entry.id, 'string');
  assert.equal(typeof entry.printedAt, 'number');
  assert.equal(entry.printer, 'office');
  assert.equal(entry.requester, 'bob');
  assert.deepEqual(entry.settings, SETTINGS);
  assert.equal(entry.reprintOf, null);
  assert.deepEqual(entry.files[0], {
    name: 'a.png', mime: 'image/png', size: 9, pageCount: 1, pages: '',
    image: { dpi: 300, placement: 'fit', position: 'center', widthMm: null },
  });
  assert.equal(entry.files[1].sourcePath, undefined);
  assert.deepEqual(entry.jobs, [{ cupsJobId: 42, fileIndexes: [0, 1], pageCount: 2, size: 7 }]);

  assert.equal(await fs.readFile(await history.originalPath(entry.id, 0), 'utf8'), 'png-bytes');
  assert.equal(await fs.readFile(await history.originalPath(entry.id, 1), 'utf8'), 'pdf');
  assert.equal(await fs.readFile(await history.jobPath(entry.id, 0), 'utf8'), 'job-pdf');
  assert.equal(await history.originalPath(entry.id, 0), path.join(dir, entry.id, 'orig-0'));
  assert.equal(await history.jobPath(entry.id, 0), path.join(dir, entry.id, 'job-0.pdf'));
  // copied, not moved
  assert.ok(await exists(path.join(srcDir, 'a.png')));
});

test('list returns newest first with totalBytes', async () => {
  const dir = await tmpDir();
  const srcDir = await tmpDir();
  const history = createHistory(dir);
  const first = await addSample(history, srcDir);
  const second = await addSample(history, srcDir, { reprintOf: first.id });

  const { entries, totalBytes } = await history.list();
  assert.deepEqual(entries.map((e) => e.id), [second.id, first.id]);
  assert.equal(entries[0].reprintOf, first.id);
  assert.equal(totalBytes, 2 * (9 + 3 + 7));
});

test('get / originalPath / jobPath reject unknown ids and out-of-range indexes with NotFoundError', async () => {
  const dir = await tmpDir();
  const srcDir = await tmpDir();
  const history = createHistory(dir);
  const entry = await addSample(history, srcDir);

  assert.equal((await history.get(entry.id)).id, entry.id);
  await assert.rejects(history.get('nope'), NotFoundError);
  await assert.rejects(history.get('../x'), NotFoundError);

  for (const id of ['nope', '../x']) {
    await assert.rejects(history.originalPath(id, 0), NotFoundError);
    await assert.rejects(history.jobPath(id, 0), NotFoundError);
  }
  for (const n of [-1, 1.5, 99, '../x', 2]) {
    await assert.rejects(history.originalPath(entry.id, n), NotFoundError);
  }
  for (const n of [-1, 1.5, 99, '../x', 1]) {
    await assert.rejects(history.jobPath(entry.id, n), NotFoundError);
  }
});

test('remove deletes the entry directory', async () => {
  const dir = await tmpDir();
  const srcDir = await tmpDir();
  const history = createHistory(dir);
  const keep = await addSample(history, srcDir);
  const drop = await addSample(history, srcDir);

  await history.remove(drop.id);

  assert.equal(await exists(path.join(dir, drop.id)), false);
  assert.ok(await exists(path.join(dir, keep.id)));
  const { entries } = await history.list();
  assert.deepEqual(entries.map((e) => e.id), [keep.id]);
  await assert.rejects(history.remove(drop.id), NotFoundError);
});

test('removeAll empties history', async () => {
  const dir = await tmpDir();
  const srcDir = await tmpDir();
  const history = createHistory(dir);
  const a = await addSample(history, srcDir);
  const b = await addSample(history, srcDir);

  await history.removeAll();

  assert.deepEqual(await history.list(), { entries: [], totalBytes: 0 });
  assert.equal(await exists(path.join(dir, a.id)), false);
  assert.equal(await exists(path.join(dir, b.id)), false);
});

test('add writes an original given as content', async () => {
  const dir = await tmpDir();
  const history = createHistory(dir);
  const entry = await history.add({
    printer: 'office',
    requester: 'bob',
    settings: SETTINGS,
    files: [{
      name: 'x.pdf', mime: 'application/pdf', size: 5, pageCount: 1, pages: '',
      image: null, content: Buffer.from('bytes'),
    }],
    jobs: [{ cupsJobId: 1, fileIndexes: [0], pageCount: 1, pdf: Buffer.from('p') }],
  });
  assert.equal(await fs.readFile(await history.originalPath(entry.id, 0), 'utf8'), 'bytes');
  assert.equal(entry.files[0].content, undefined);
});

test('add leaves no entry when a source file is missing', async () => {
  const dir = await tmpDir();
  const history = createHistory(dir);

  await assert.rejects(history.add({
    printer: 'office',
    requester: 'bob',
    settings: SETTINGS,
    files: [{
      name: 'x.pdf', mime: 'application/pdf', size: 1, pageCount: 1, pages: '',
      image: null, sourcePath: path.join(dir, 'does-not-exist'),
    }],
    jobs: [{ cupsJobId: 1, fileIndexes: [0], pageCount: 1, pdf: Buffer.from('p') }],
  }));

  assert.deepEqual((await history.list()).entries, []);
  const leftovers = (await fs.readdir(dir)).filter((name) => name !== 'index.json');
  assert.deepEqual(leftovers, []);
});

test('index survives a new createHistory on the same dir', async () => {
  const dir = await tmpDir();
  const srcDir = await tmpDir();
  const entry = await addSample(createHistory(dir), srcDir);

  const reopened = createHistory(dir);
  assert.deepEqual(await reopened.get(entry.id), entry);
  assert.equal(await fs.readFile(await reopened.jobPath(entry.id, 0), 'utf8'), 'job-pdf');
});
