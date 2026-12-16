import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { MAX_IMAGE_PIXELS } from '../convert.js';
import { NotFoundError, OrderMismatchError } from '../store.js';
import { DEFAULT_EDITS, validateEdits } from './render.js';

// The shared batch of scanned pages: raw PNGs plus their edits, in batch order.
export function createBatch(dir) {
  const indexPath = path.join(dir, 'index.json');
  mkdirSync(dir, { recursive: true });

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

  async function writeIndex(pages) {
    const tmpPath = `${indexPath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(pages, null, 2));
    await fs.rename(tmpPath, indexPath);
  }

  function pngPath(id) {
    return path.join(dir, `${id}.png`);
  }

  async function list() {
    return readIndex();
  }

  async function get(id) {
    const pages = await readIndex();
    const page = pages.find((p) => p.id === id);
    if (!page) throw new NotFoundError(id);
    return page;
  }

  async function rawPath(id) {
    await get(id);
    return pngPath(id);
  }

  async function add({ png, dpi }) {
    const { width, height } = await sharp(png, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    const id = crypto.randomUUID();
    // PNG first, so a crash never leaves the index pointing at a missing file.
    await fs.writeFile(pngPath(id), png);

    const page = {
      id,
      createdAt: Date.now(),
      dpi,
      width,
      height,
      edits: structuredClone(DEFAULT_EDITS),
    };
    return exclusive(async () => {
      const pages = await readIndex();
      pages.push(page);
      await writeIndex(pages);
      return page;
    });
  }

  async function setEdits(id, input) {
    const edits = validateEdits(input);
    return exclusive(async () => {
      const pages = await readIndex();
      const page = pages.find((p) => p.id === id);
      if (!page) throw new NotFoundError(id);
      page.edits = edits;
      await writeIndex(pages);
      return page;
    });
  }

  function reorder(ids) {
    return exclusive(async () => {
      const pages = await readIndex();
      const byId = new Map(pages.map((p) => [p.id, p]));
      const sameSet = ids.length === pages.length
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
      const pages = await readIndex();
      const remaining = pages.filter((p) => p.id !== id);
      if (remaining.length === pages.length) throw new NotFoundError(id);
      await writeIndex(remaining);
    });
    await fs.rm(pngPath(id), { force: true });
  }

  // Removes the listed pages; ids no longer in the batch are ignored.
  async function removeMany(ids) {
    const removedIds = await exclusive(async () => {
      const pages = await readIndex();
      const isListed = (p) => ids.includes(p.id);
      const removed = pages.filter(isListed);
      if (removed.length > 0) {
        await writeIndex(pages.filter((p) => !isListed(p)));
      }
      return removed.map((p) => p.id);
    });
    for (const id of removedIds) {
      await fs.rm(pngPath(id), { force: true });
    }
  }

  async function clear() {
    const removedIds = await exclusive(async () => {
      const pages = await readIndex();
      await writeIndex([]);
      return pages.map((p) => p.id);
    });
    for (const id of removedIds) {
      await fs.rm(pngPath(id), { force: true });
    }
  }

  return {
    list, add, get, rawPath, setEdits, reorder, remove, removeMany, clear,
  };
}
