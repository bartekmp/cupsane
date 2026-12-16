import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NotFoundError } from '../store.js';

const MAX_NAME_LENGTH = 120;
const EXT_PATTERN = /^[a-z0-9]{1,5}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const PATH_CHARS = /[/\\:]/g;

export class InvalidNameError extends Error {
  constructor() {
    super('Name is empty after removing invalid characters');
    this.name = 'InvalidNameError';
  }
}

export function sanitizeName(name) {
  // Whitespace first, so tabs and newlines become spaces before control chars are stripped.
  const cleaned = String(name ?? '')
    .replace(/\s+/g, ' ')
    .replace(CONTROL_CHARS, '')
    .replace(PATH_CHARS, '')
    .replace(/ +/g, ' ')
    .trim();
  // Cut by code points, so an emoji at the limit is never split into a lone surrogate.
  const truncated = Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('').trim();
  if (truncated === '') throw new InvalidNameError();
  return truncated;
}

// Saved scan files (PDF, images, text) with optional JPEG thumbnails.
export function createLibrary(dir) {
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

  async function writeIndex(entries) {
    const tmpPath = `${indexPath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(entries, null, 2));
    await fs.rename(tmpPath, indexPath);
  }

  function dataPath(entry) {
    return path.join(dir, `${entry.id}.${entry.ext}`);
  }

  function thumbPath(id) {
    return path.join(dir, `${id}.thumb.jpg`);
  }

  async function deleteFiles(entry) {
    await fs.rm(dataPath(entry), { force: true });
    await fs.rm(thumbPath(entry.id), { force: true });
  }

  async function list() {
    const entries = await readIndex();
    // Index is in insertion order; reverse first so same-millisecond ties stay newest first.
    const newestFirst = [...entries].reverse().sort((a, b) => b.createdAt - a.createdAt);
    let totalBytes = 0;
    for (const entry of entries) totalBytes += entry.size;
    return { entries: newestFirst, totalBytes };
  }

  async function get(id) {
    const entries = await readIndex();
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw new NotFoundError(id);
    return entry;
  }

  async function filePath(id) {
    return dataPath(await get(id));
  }

  async function thumbnailPath(id) {
    await get(id);
    const thumb = thumbPath(id);
    try {
      await fs.access(thumb);
    } catch {
      // Entries without a preview (e.g. txt) have no thumbnail file.
      throw new NotFoundError(id);
    }
    return thumb;
  }

  async function add({
    name, ext, mime, buffer, pageCount, thumbnail,
  }) {
    const safeName = sanitizeName(name);
    if (!EXT_PATTERN.test(ext)) throw new Error(`Invalid file extension: ${ext}`);

    const entry = {
      id: crypto.randomUUID(),
      name: safeName,
      ext,
      mime,
      size: buffer.length,
      pageCount,
      createdAt: Date.now(),
    };
    // Files first, so a crash never leaves the index pointing at a missing file.
    await fs.writeFile(dataPath(entry), buffer);
    if (thumbnail) await fs.writeFile(thumbPath(entry.id), thumbnail);

    return exclusive(async () => {
      const entries = await readIndex();
      entries.push(entry);
      await writeIndex(entries);
      return entry;
    });
  }

  async function rename(id, name) {
    const safeName = sanitizeName(name);
    return exclusive(async () => {
      const entries = await readIndex();
      const entry = entries.find((e) => e.id === id);
      if (!entry) throw new NotFoundError(id);
      entry.name = safeName;
      await writeIndex(entries);
      return entry;
    });
  }

  async function remove(id) {
    const removed = await exclusive(async () => {
      const entries = await readIndex();
      const entry = entries.find((e) => e.id === id);
      if (!entry) throw new NotFoundError(id);
      await writeIndex(entries.filter((e) => e.id !== id));
      return entry;
    });
    await deleteFiles(removed);
  }

  async function removeAll() {
    const removed = await exclusive(async () => {
      const entries = await readIndex();
      await writeIndex([]);
      return entries;
    });
    for (const entry of removed) {
      await deleteFiles(entry);
    }
  }

  return {
    add, list, get, filePath, thumbnailPath, rename, remove, removeAll,
  };
}
