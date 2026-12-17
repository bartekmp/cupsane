import fs from 'node:fs/promises';
import sharp from 'sharp';
import { MAX_IMAGE_PIXELS } from '../convert.js';
import { NotFoundError } from '../store.js';
import {
  InvalidRequestError, addToQueue, attachmentDisposition, pad2,
} from '../routes.js';
import { renderPage } from './render.js';
import { createLimiter } from './limiter.js';
import { buildOutputs, checkOutputRequest } from './output.js';
import { sanitizeName } from './library.js';
import { sanitizePreferences } from './preferences.js';

const MAX_PREFERENCES_BYTES = 64 * 1024;
const IMAGE_SIZES = { thumb: 320, full: 2000 };
const LIBRARY_THUMB_SIZE = 320;
// A 600 dpi page decodes to ~100 MB of pixels per render step; cap parallel renders.
const MAX_PARALLEL_RENDERS = 2;
// Page image URLs carry a version of the edits, so a versioned image never changes.
const VERSIONED_IMAGE_CACHE = 'private, max-age=31536000, immutable';

const scanRequestSchema = {
  body: {
    type: 'object',
    required: ['device', 'settings'],
    properties: {
      device: { type: 'string', minLength: 1 },
      settings: { type: 'object' },
    },
  },
};

const optionsSchema = {
  querystring: {
    type: 'object',
    required: ['device'],
    properties: {
      device: { type: 'string', minLength: 1 },
    },
  },
};

const pageImageSchema = {
  querystring: {
    type: 'object',
    properties: {
      size: { type: 'string', enum: Object.keys(IMAGE_SIZES), default: 'thumb' },
      v: { type: 'string' },
    },
  },
};

const editsSchema = {
  body: {
    type: 'object',
    required: ['edits'],
    properties: {
      edits: { type: 'object' },
    },
  },
};

const saveSchema = {
  body: {
    type: 'object',
    required: ['format'],
    properties: {
      format: { type: 'string' },
      quality: { type: ['string', 'null'] },
      name: { type: ['string', 'null'] },
      keepBatch: { type: 'boolean', default: false },
    },
  },
};

const renameSchema = {
  body: {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
    },
  },
};

// A file listed in an index may be deleted by another request before we read it.
async function readStoredFile(filePath, id) {
  try {
    return await fs.readFile(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') throw new NotFoundError(id);
    throw err;
  }
}

function toJpeg(png) {
  return sharp(png, { limitInputPixels: MAX_IMAGE_PIXELS }).jpeg().toBuffer();
}

function thumbnailJpeg(png) {
  return sharp(png, { limitInputPixels: MAX_IMAGE_PIXELS })
    .resize(LIBRARY_THUMB_SIZE, LIBRARY_THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
    .jpeg()
    .toBuffer();
}

// scan-YYYY-MM-DD_HH-mm in the server's local time.
function defaultScanName(date = new Date()) {
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const time = `${pad2(date.getHours())}-${pad2(date.getMinutes())}`;
  return `scan-${day}_${time}`;
}

// The UI sends null or '' for "default quality".
function normalizeQuality(quality) {
  if (quality === null || quality === '') return undefined;
  return quality;
}

// ids must be checked before reorder: Fastify's schema coercion would turn a string into [string].
function checkIds(body) {
  const ids = body?.ids;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
    throw new InvalidRequestError('ids must be an array of strings');
  }
  return ids;
}

export function registerScanRoutes(app, config, {
  scanner, batch, library, preferences, store, convert, ocrAvailable,
}) {
  const limitRender = createLimiter(MAX_PARALLEL_RENDERS);

  function renderBatchPage(page, maxDimension) {
    return limitRender(async () => {
      const raw = await readStoredFile(await batch.rawPath(page.id), page.id);
      return renderPage(raw, page.edits, { maxDimension });
    });
  }

  app.get('/api/scan/devices', async (request) => {
    return scanner.listDevices({ refresh: request.query.refresh === '1' });
  });

  app.get('/api/scan/options', { schema: optionsSchema }, async (request) => {
    return scanner.getOptions(request.query.device);
  });

  app.post('/api/scan/preview', { schema: scanRequestSchema }, async (request, reply) => {
    const { device, settings } = request.body;
    const { png } = await scanner.preview(device, settings);
    return reply.type('image/jpeg').send(await toJpeg(png));
  });

  // Not tied to the request: if the client goes away mid-scan, the page still lands in the batch.
  app.post('/api/scan/pages', { schema: scanRequestSchema }, async (request) => {
    const { device, settings } = request.body;
    const scanned = await scanner.scan(device, settings);
    return batch.add(scanned);
  });

  app.get('/api/scan/preferences', async () => preferences.get());

  app.put('/api/scan/preferences', { bodyLimit: MAX_PREFERENCES_BYTES }, async (request, reply) => {
    const clean = sanitizePreferences(request.body);
    if (!clean) {
      throw new InvalidRequestError('invalid scan preferences');
    }
    await preferences.set(clean);
    return reply.code(204).send();
  });

  app.get('/api/scan/batch', async () => batch.list());

  app.get('/api/scan/batch/pages/:id/image', { schema: pageImageSchema }, async (request, reply) => {
    const page = await batch.get(request.params.id);
    const png = await renderBatchPage(page, IMAGE_SIZES[request.query.size]);
    if (request.query.v !== undefined) {
      reply.header('cache-control', VERSIONED_IMAGE_CACHE);
    }
    return reply.type('image/jpeg').send(await toJpeg(png));
  });

  app.patch('/api/scan/batch/pages/:id', { schema: editsSchema }, async (request) => {
    return batch.setEdits(request.params.id, request.body.edits);
  });

  app.post('/api/scan/batch/order', async (request) => {
    return batch.reorder(checkIds(request.body));
  });

  app.delete('/api/scan/batch/pages/:id', async (request, reply) => {
    await batch.remove(request.params.id);
    return reply.code(204).send();
  });

  app.delete('/api/scan/batch', async (request, reply) => {
    await batch.clear();
    return reply.code(204).send();
  });

  app.post('/api/scan/save', { schema: saveSchema }, async (request) => {
    const { format, keepBatch } = request.body;
    const quality = normalizeQuality(request.body.quality);
    const baseName = request.body.name ? sanitizeName(request.body.name) : defaultScanName();
    // Fail fast on a bad format or missing OCR, before the slow render step.
    checkOutputRequest({ format, quality, ocrAvailable });

    const pages = await batch.list();
    if (pages.length === 0) {
      throw new InvalidRequestError('The scan batch is empty');
    }

    const rendered = [];
    for (const page of pages) {
      rendered.push({ png: await renderBatchPage(page), dpi: page.dpi });
    }
    const outputs = await limitRender(() => buildOutputs(rendered, {
      format, quality, ocrLang: config.ocrLang, ocrAvailable,
    }));

    const entries = [];
    for (const [index, output] of outputs.entries()) {
      const name = outputs.length > 1 ? `${baseName}-${index + 1}` : baseName;
      // One output per page (jpeg/png/tiff) shows its own page; combined outputs show the first.
      const previewPage = outputs.length > 1 ? rendered[index] : rendered[0];
      const thumbnail = output.ext === 'txt' ? null : await thumbnailJpeg(previewPage.png);
      entries.push(await library.add({
        name,
        ext: output.ext,
        mime: output.mime,
        buffer: output.buffer,
        pageCount: output.pageCount,
        thumbnail,
      }));
    }

    // Only the saved pages: others may have been scanned while this save was rendering.
    if (!keepBatch) {
      await batch.removeMany(pages.map((page) => page.id));
    }
    return entries;
  });

  app.get('/api/scans', async () => library.list());

  app.get('/api/scans/:id/file', async (request, reply) => {
    const { id } = request.params;
    const entry = await library.get(id);
    const buffer = await readStoredFile(await library.filePath(id), id);
    return reply
      .type(entry.mime)
      .header('content-disposition', attachmentDisposition(`${entry.name}.${entry.ext}`))
      .send(buffer);
  });

  // The file as a browser can show it: no download header, and TIFF (which browsers
  // cannot display) converted to PNG.
  app.get('/api/scans/:id/view', async (request, reply) => {
    const { id } = request.params;
    const entry = await library.get(id);
    const buffer = await readStoredFile(await library.filePath(id), id);
    if (entry.ext === 'tif') {
      const png = await limitRender(() => sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS }).png().toBuffer());
      return reply.type('image/png').send(png);
    }
    return reply.type(entry.mime).send(buffer);
  });

  app.get('/api/scans/:id/thumbnail', async (request, reply) => {
    const { id } = request.params;
    const buffer = await readStoredFile(await library.thumbnailPath(id), id);
    return reply.type('image/jpeg').send(buffer);
  });

  app.patch('/api/scans/:id', { schema: renameSchema }, async (request) => {
    return library.rename(request.params.id, request.body.name);
  });

  app.delete('/api/scans/:id', async (request, reply) => {
    await library.remove(request.params.id);
    return reply.code(204).send();
  });

  app.delete('/api/scans', async (request, reply) => {
    await library.removeAll();
    return reply.code(204).send();
  });

  // Without the print module there is no queue, so the route does not exist (404 not_found).
  if (config.modules.includes('print')) {
    app.post('/api/scans/:id/print', async (request) => {
      const { id } = request.params;
      const entry = await library.get(id);
      const buffer = await readStoredFile(await library.filePath(id), id);
      return addToQueue(store, convert, buffer, `${entry.name}.${entry.ext}`, entry.mime);
    });
  }
}
