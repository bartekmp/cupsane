import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class NotFoundError extends Error {
  constructor(id) {
    super(`File not found: ${id}`);
    this.name = 'NotFoundError';
  }
}

export class OrderMismatchError extends Error {
  constructor() {
    super('Order ids do not match stored files');
    this.name = 'OrderMismatchError';
  }
}

export class InvalidImageSettingError extends Error {
  constructor(id) {
    super(`Image settings apply only to image files: ${id}`);
    this.name = 'InvalidImageSettingError';
  }
}

export function createStore(dataDir) {
  const indexPath = path.join(dataDir, 'index.json');
  const filesDir = path.join(dataDir, 'files');
  mkdirSync(filesDir, { recursive: true });

  // All index mutations run one after another through this promise chain.
  let chain = Promise.resolve();
  function exclusive(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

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

  function origPath(id) {
    return path.join(filesDir, `${id}.orig`);
  }

  function pdfPath(id) {
    return path.join(filesDir, `${id}.pdf`);
  }

  async function deleteFiles(id) {
    await fs.rm(origPath(id), { force: true });
    await fs.rm(pdfPath(id), { force: true });
  }

  async function add({ name, mime, size, pageCount, image = null }, originalBuffer, pdfBuffer) {
    const id = crypto.randomUUID();
    await fs.writeFile(origPath(id), originalBuffer);
    await fs.writeFile(pdfPath(id), pdfBuffer);

    const entry = {
      id, name, mime, size, pageCount,
      uploadedAt: Date.now(),
      selected: true,
      pages: '',
      image: null,
    };
    if (image) {
      entry.image = { dpi: image.dpi, placement: 'fit', position: 'center', widthMm: null };
    }
    return exclusive(async () => {
      const entries = await readIndex();
      entries.push(entry);
      await writeIndex(entries);
      return entry;
    });
  }

  async function list() {
    return readIndex();
  }

  function update(id, { selected, pages, placement, position, widthMm }) {
    return exclusive(async () => {
      const entries = await readIndex();
      const entry = entries.find((e) => e.id === id);
      if (!entry) throw new NotFoundError(id);

      const changesImage = placement !== undefined || position !== undefined || widthMm !== undefined;
      if (changesImage && !entry.image) throw new InvalidImageSettingError(id);

      if (selected !== undefined) entry.selected = selected;
      if (pages !== undefined) entry.pages = pages;
      if (placement !== undefined) entry.image.placement = placement;
      if (position !== undefined) entry.image.position = position;
      if (widthMm !== undefined) entry.image.widthMm = widthMm;
      await writeIndex(entries);
      return entry;
    });
  }

  function reorder(ids) {
    return exclusive(async () => {
      const entries = await readIndex();
      const byId = new Map(entries.map((e) => [e.id, e]));
      const sameSet = ids.length === entries.length
        && new Set(ids).size === ids.length
        && ids.every((id) => byId.has(id));
      if (!sameSet) throw new OrderMismatchError();

      const reordered = ids.map((id) => byId.get(id));
      await writeIndex(reordered);
      return reordered;
    });
  }

  async function remove(id) {
    await exclusive(async () => {
      const entries = await readIndex();
      const remaining = entries.filter((e) => e.id !== id);
      if (remaining.length === entries.length) throw new NotFoundError(id);
      await writeIndex(remaining);
    });
    await deleteFiles(id);
  }

  async function removeMany(ids) {
    const removedIds = await exclusive(async () => {
      const entries = await readIndex();
      const isListed = (e) => ids.includes(e.id);
      const removed = entries.filter(isListed);
      if (removed.length > 0) {
        await writeIndex(entries.filter((e) => !isListed(e)));
      }
      return removed.map((e) => e.id);
    });
    for (const id of removedIds) {
      await deleteFiles(id);
    }
    return removedIds;
  }

  async function clear() {
    const removedIds = await exclusive(async () => {
      const entries = await readIndex();
      await writeIndex([]);
      return entries.map((e) => e.id);
    });
    for (const id of removedIds) {
      await deleteFiles(id);
    }
  }

  async function sweep(maxAgeMs, now = Date.now()) {
    const removedIds = await exclusive(async () => {
      const entries = await readIndex();
      const isExpired = (e) => now - e.uploadedAt > maxAgeMs;
      const expired = entries.filter(isExpired);
      if (expired.length > 0) {
        await writeIndex(entries.filter((e) => !isExpired(e)));
      }
      return expired.map((e) => e.id);
    });
    for (const id of removedIds) {
      await deleteFiles(id);
    }
    return removedIds;
  }

  return {
    add, list, update, reorder, remove, removeMany, clear, origPath, pdfPath, sweep,
  };
}
