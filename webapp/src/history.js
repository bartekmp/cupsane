import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NotFoundError } from './store.js';

export function createHistory(historyDir) {
  const indexPath = path.join(historyDir, 'index.json');
  mkdirSync(historyDir, { recursive: true });

  // All index mutations run one after another through this promise chain.
  let chain = Promise.resolve();
  function exclusive(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  // Stored oldest first; list() reverses.
  async function readIndex() {
    try {
      return JSON.parse(await fs.readFile(indexPath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function writeIndex(entries) {
    const tmpPath = `${indexPath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(entries, null, 2));
    await fs.rename(tmpPath, indexPath);
  }

  function entryDir(id) {
    return path.join(historyDir, id);
  }

  async function writeEntryFiles(id, files, jobs) {
    const dir = entryDir(id);
    await fs.mkdir(dir);
    try {
      for (let i = 0; i < files.length; i++) {
        const target = path.join(dir, `orig-${i}`);
        if (files[i].content) {
          await fs.writeFile(target, files[i].content);
        } else {
          // copyFile, not rename: the source may be on another filesystem.
          await fs.copyFile(files[i].sourcePath, target);
        }
      }
      for (let i = 0; i < jobs.length; i++) {
        await fs.writeFile(path.join(dir, `job-${i}.pdf`), jobs[i].pdf);
      }
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  async function add({ printer, requester, settings, files, jobs, reprintOf = null }) {
    const id = crypto.randomUUID();
    await writeEntryFiles(id, files, jobs);

    const entry = {
      id,
      printedAt: Date.now(),
      printer,
      requester,
      settings,
      files: files.map(({ name, mime, size, pageCount, pages, image }) => (
        { name, mime, size, pageCount, pages, image }
      )),
      jobs: jobs.map(({ cupsJobId, fileIndexes, pageCount, pdf }) => (
        { cupsJobId, fileIndexes, pageCount, size: pdf.length }
      )),
      reprintOf,
    };
    return exclusive(async () => {
      const entries = await readIndex();
      entries.push(entry);
      await writeIndex(entries);
      return entry;
    });
  }

  async function list() {
    const entries = (await readIndex()).reverse();
    let totalBytes = 0;
    for (const entry of entries) {
      for (const file of entry.files) totalBytes += file.size;
      for (const job of entry.jobs) totalBytes += job.size;
    }
    return { entries, totalBytes };
  }

  async function get(id) {
    const entry = (await readIndex()).find((e) => e.id === id);
    if (!entry) throw new NotFoundError(id);
    return entry;
  }

  function checkIndex(id, n, items) {
    const valid = Number.isInteger(n) && n >= 0 && n < items.length;
    if (!valid) throw new NotFoundError(`${id}/${n}`);
  }

  async function originalPath(id, n) {
    const entry = await get(id);
    checkIndex(id, n, entry.files);
    return path.join(entryDir(id), `orig-${n}`);
  }

  async function jobPath(id, n) {
    const entry = await get(id);
    checkIndex(id, n, entry.jobs);
    return path.join(entryDir(id), `job-${n}.pdf`);
  }

  async function remove(id) {
    await exclusive(async () => {
      const entries = await readIndex();
      const remaining = entries.filter((e) => e.id !== id);
      if (remaining.length === entries.length) throw new NotFoundError(id);
      await writeIndex(remaining);
    });
    await fs.rm(entryDir(id), { recursive: true, force: true });
  }

  async function removeAll() {
    const removedIds = await exclusive(async () => {
      const entries = await readIndex();
      await writeIndex([]);
      return entries.map((e) => e.id);
    });
    for (const id of removedIds) {
      await fs.rm(entryDir(id), { recursive: true, force: true });
    }
  }

  return {
    add, list, get, originalPath, jobPath, remove, removeAll,
  };
}
