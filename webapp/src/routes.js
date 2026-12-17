import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { NotFoundError, OrderMismatchError, InvalidImageSettingError } from './store.js';
import {
  UnsupportedTypeError, ConversionError, PasswordRequiredError, PasswordWrongError,
} from './convert.js';
import { buildJobPdf, parsePageRanges, RangeSpecError } from './job.js';
import { CupsError, InvalidInputError } from './cups.js';
import { ScannerBusyError, ScannerUnreachableError, ScanSettingError } from './scan/sane.js';
import { InvalidEditError } from './scan/render.js';
import { InvalidFormatError, OcrUnavailableError } from './scan/output.js';
import { InvalidNameError } from './scan/library.js';
import { InvalidDefaultsError } from './defaults-store.js';

// A request body that fails a check done in the handler (not by the JSON schema).
export class InvalidRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidRequestError';
  }
}

class NothingSelectedError extends Error {
  constructor() {
    super('No file selected');
    this.name = 'NothingSelectedError';
  }
}

// The history entry's printer queue no longer exists in CUPS.
class PrinterMissingError extends Error {
  constructor(name) {
    super(`unknown printer: ${name}`);
    this.name = 'PrinterMissingError';
  }
}

// Browsing for printers over mDNS failed (no multicast, socket error).
class DiscoveryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

const ERROR_MAP = [
  [UnsupportedTypeError, 415, 'unsupported_type'],
  [PasswordRequiredError, 422, 'password_required'],
  [PasswordWrongError, 422, 'password_wrong'],
  [ConversionError, 422, 'conversion_failed'],
  [RangeSpecError, 400, 'range_invalid'],
  [NotFoundError, 404, 'not_found'],
  [OrderMismatchError, 400, 'order_mismatch'],
  [InvalidImageSettingError, 400, 'invalid_request'],
  [NothingSelectedError, 400, 'nothing_selected'],
  [PrinterMissingError, 404, 'printer_missing'],
  [InvalidInputError, 400, 'invalid_request'],
  [CupsError, 502, 'cups_error'],
  [DiscoveryError, 502, 'discovery_failed'],
  [InvalidRequestError, 400, 'invalid_request'],
  [ScannerBusyError, 409, 'scanner_busy'],
  [ScannerUnreachableError, 502, 'scanner_unreachable'],
  [OcrUnavailableError, 400, 'ocr_unavailable'],
  [ScanSettingError, 400, 'invalid_request'],
  [InvalidEditError, 400, 'invalid_request'],
  [InvalidFormatError, 400, 'invalid_request'],
  [InvalidNameError, 400, 'invalid_request'],
  [InvalidDefaultsError, 400, 'invalid_request'],
];

const MAX_DEFAULTS_BYTES = 64 * 1024;
const DEFAULT_LAYOUT = { paper: 'A4', orientation: 'auto', marginMm: 0, fit: true, imagesPerSheet: 1 };

const patchFileSchema = {
  body: {
    type: 'object',
    properties: {
      selected: { type: 'boolean' },
      pages: { type: 'string', maxLength: 200 },
      placement: { type: 'string', enum: ['fit', 'fill', 'stretch', 'actual', 'width'] },
      position: { type: 'string', enum: ['center', 'top-left'] },
      widthMm: { type: ['number', 'null'], minimum: 10, maximum: 1000 },
    },
  },
};

const renamePrinterSchema = {
  body: {
    type: 'object',
    required: ['label'],
    properties: {
      label: { type: 'string', maxLength: 127 },
    },
  },
};

const probePrinterSchema = {
  body: {
    type: 'object',
    required: ['address'],
    properties: {
      address: { type: 'string', maxLength: 253 },
    },
  },
};

const addPrinterSchema = {
  body: {
    type: 'object',
    required: ['name', 'uri'],
    properties: {
      name: { type: 'string', maxLength: 127 },
      uri: { type: 'string', maxLength: 512 },
    },
  },
};

const orderSchema = {
  body: {
    type: 'object',
    required: ['ids'],
    properties: {
      ids: { type: 'array', items: { type: 'string' } },
    },
  },
};

// Validation failure is turned into a 404 in the handler (see checkIndexParam).
const historyFileSchema = {
  params: {
    type: 'object',
    properties: {
      n: { type: 'string', pattern: '^\\d+$' },
    },
  },
};

function jobSchema({ requirePrinter }) {
  return {
    body: {
      type: 'object',
      required: requirePrinter ? ['printer'] : [],
      properties: {
        printer: { type: 'string' },
        merge: { type: 'boolean', default: true },
        copies: { type: 'integer', minimum: 1, maximum: 99, default: 1 },
        layout: {
          type: 'object',
          default: DEFAULT_LAYOUT,
          properties: {
            paper: { type: 'string', default: DEFAULT_LAYOUT.paper },
            orientation: {
              type: 'string',
              enum: ['auto', 'portrait', 'landscape'],
              default: DEFAULT_LAYOUT.orientation,
            },
            marginMm: { type: 'number', minimum: 0, maximum: 50, default: DEFAULT_LAYOUT.marginMm },
            fit: { type: 'boolean', default: DEFAULT_LAYOUT.fit },
            imagesPerSheet: { type: 'integer', enum: [1, 2, 4], default: DEFAULT_LAYOUT.imagesPerSheet },
          },
        },
        options: {
          type: 'object',
          default: {},
          additionalProperties: { type: 'string' },
        },
      },
    },
  };
}

// With merge off every file is its own job, so each image gets its own sheet.
// Preview uses the same rule so it matches what prints.
function effectiveLayout({ merge, layout }) {
  return merge ? layout : { ...layout, imagesPerSheet: 1 };
}

function toErrorReply(err) {
  for (const [ErrorClass, status, code] of ERROR_MAP) {
    if (err instanceof ErrorClass) {
      return { status, code, message: err.message };
    }
  }
  if (err.code === 'FST_REQ_FILE_TOO_LARGE') {
    return { status: 413, code: 'too_large', message: err.message };
  }
  // Schema validation and other client errors raised by Fastify or its plugins.
  if (err.validation || (err.statusCode >= 400 && err.statusCode < 500)) {
    return { status: err.statusCode ?? 400, code: 'invalid_request', message: err.message };
  }
  return null;
}

// Non-digit indexes (e.g. "-1", "abc") mean "no such file", not a bad request.
function checkIndexParam(request) {
  if (request.validationError) {
    throw new NotFoundError(`${request.params.id}/${request.params.n}`);
  }
  return Number(request.params.n);
}

// RFC 5987 value: encodeURIComponent leaves ' ( ) * unescaped, which attr-char forbids.
function encodeRfc5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function attachmentDisposition(filename) {
  const asciiFallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

export function pad2(value) {
  return String(value).padStart(2, '0');
}

// <YYYY-MM-DD_HH-mm>-<printer label>[-<n+1>].pdf, in the server's local time.
function jobFilename(entry, n) {
  const d = new Date(entry.printedAt);
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
  const label = entry.printer.label.replace(/[^A-Za-z0-9_-]/g, '_');
  const suffix = entry.jobs.length > 1 ? `-${n + 1}` : '';
  return `${date}_${time}-${label}${suffix}.pdf`;
}

async function pdfPageCount(pdf) {
  return (await PDFDocument.load(pdf)).getPageCount();
}

// Accepted jobs as given to history.add: files in print order, each job pointing at its files.
function historyFilesAndJobs(accepted) {
  const files = [];
  const jobs = [];
  for (const job of accepted) {
    const fileIndexes = [];
    for (const file of job.files) {
      fileIndexes.push(files.length);
      files.push(file);
    }
    jobs.push({
      cupsJobId: job.cupsJobId, fileIndexes, pageCount: job.pageCount, pdf: job.pdf,
    });
  }
  return { files, jobs };
}

// The job(s) CUPS accepted did print, so a history error must not look like a failed print.
function printReply(reply, { accepted, failure, historyId }) {
  const jobIds = accepted.map((job) => job.cupsJobId);
  const jobs = accepted.map((job) => ({
    jobId: job.cupsJobId,
    name: job.files.map((file) => file.name).join(', '),
    pageCount: job.pageCount,
  }));
  if (failure) {
    // Report jobs that were already submitted, so a retry does not print them twice.
    let known = toErrorReply(failure);
    if (!known) {
      reply.log.error(failure);
      known = { status: 500, code: 'internal', message: 'Internal server error' };
    }
    const message = `${known.message} (already sent: ${jobIds.join(', ')})`;
    return reply.code(known.status).send({ code: known.code, message, jobIds });
  }
  if (historyId === null) {
    return {
      jobIds, jobs, historyId: null, historyError: true,
    };
  }
  return { jobIds, jobs, historyId };
}

function sendDownload(reply, filePath, mime, filename) {
  return reply
    .type(mime)
    .header('content-disposition', attachmentDisposition(filename))
    .send(createReadStream(filePath));
}

// Maps known errors to { code, message }; installed for every module.
export function registerErrorHandler(app) {
  app.setErrorHandler((err, request, reply) => {
    const known = toErrorReply(err);
    if (known) {
      return reply.code(known.status).send({ code: known.code, message: known.message });
    }
    request.log.error(err);
    return reply.code(500).send({ code: 'internal', message: 'Internal server error' });
  });
}

// Converts a file to PDF and adds it to the print queue. Returns the queue entry.
export async function addToQueue(store, convert, buffer, filename, mime, password) {
  const { pdf, pageCount, image } = await convert.toPdf(buffer, filename, password);
  const meta = {
    name: filename, mime, size: buffer.length, pageCount, image,
  };
  return store.add(meta, buffer, pdf);
}

export function registerRoutes(app, config, {
  store, convert, cups, history, requester, discoverPrinters, printDefaults,
}) {
  async function selectedSources({ withOriginals = false } = {}) {
    const selected = (await store.list()).filter((entry) => entry.selected);
    if (selected.length === 0) {
      throw new NothingSelectedError();
    }
    const sources = [];
    for (const entry of selected) {
      const pdf = await fs.readFile(store.pdfPath(entry.id));
      // Read now: another device may delete the queue file before it moves to history.
      const original = withOriginals ? await fs.readFile(store.origPath(entry.id)) : null;
      sources.push({
        entry, original, pdf, pages: entry.pages, image: entry.image,
      });
    }
    return sources;
  }

  // The job is already printed, so a failed label lookup must not drop its history.
  async function printerRecord(request, name) {
    try {
      const found = (await cups.listPrinters()).find((p) => p.name === name);
      return { name, label: found?.label ?? name };
    } catch (err) {
      request.log.error(err);
      return { name, label: name };
    }
  }

  // Returns the new entry id, or null when history could not be written.
  async function recordHistory(request, {
    printerName, settings, accepted, reprintOf = null,
  }) {
    try {
      const { files, jobs } = historyFilesAndJobs(accepted);
      const entry = await history.add({
        printer: await printerRecord(request, printerName),
        requester: await requester({ ip: request.ip, userAgent: request.headers['user-agent'] }),
        settings,
        files,
        jobs,
        reprintOf,
      });
      return entry.id;
    } catch (err) {
      request.log.error(err);
      return null;
    }
  }

  app.get('/api/files', async () => store.list());

  // The optional "password" field applies to the files that follow it (the UI sends one file per request).
  // Files are converted as they stream in, so memory stays at one file; hence the password must come first.
  app.post('/api/files', async (request) => {
    const added = [];
    let password;
    let sawFile = false;
    const parts = request.parts({ limits: { fileSize: config.maxUploadBytes } });
    for await (const part of parts) {
      if (part.type === 'field') {
        if (part.fieldname !== 'password') continue;
        if (sawFile) throw new InvalidRequestError('The password field must precede the files');
        password = part.value;
      } else if (part.fieldname === 'file') {
        sawFile = true;
        // Throws RequestFileTooLargeError when the file was truncated at the size limit.
        const original = await part.toBuffer();
        added.push(await addToQueue(store, convert, original, part.filename, part.mimetype, password));
      } else {
        part.file.resume();
      }
    }
    return added;
  });

  app.delete('/api/files', async (request, reply) => {
    await store.clear();
    return reply.code(204).send();
  });

  app.put('/api/files/order', { schema: orderSchema }, async (request) => {
    return store.reorder(request.body.ids);
  });

  app.patch('/api/files/:id', { schema: patchFileSchema }, async (request) => {
    const { id } = request.params;
    const { selected, pages, placement, position, widthMm } = request.body ?? {};
    const entry = (await store.list()).find((e) => e.id === id);
    if (!entry) {
      throw new NotFoundError(id);
    }
    if (pages !== undefined) {
      parsePageRanges(pages, entry.pageCount);
    }
    return store.update(id, { selected, pages, placement, position, widthMm });
  });

  app.delete('/api/files/:id', async (request, reply) => {
    await store.remove(request.params.id);
    return reply.code(204).send();
  });

  app.get('/api/printers', async () => cups.listPrinters());

  // Before /:name routes so "discover" is not taken for a printer name.
  app.get('/api/printers/discover', async (request) => {
    try {
      return { printers: await discoverPrinters() };
    } catch (err) {
      request.log.warn({ err }, 'discovery failed');
      throw new DiscoveryError(err.message);
    }
  });

  app.post('/api/printers/probe', { schema: probePrinterSchema }, async (request) => {
    return cups.probePrinter(request.body.address);
  });

  app.post('/api/printers', { schema: addPrinterSchema }, async (request, reply) => {
    const { name, uri } = request.body;
    await cups.addPrinter(name, uri);
    return reply.code(201).send({ name });
  });

  app.delete('/api/printers/:name', async (request, reply) => {
    await cups.removePrinter(request.params.name);
    return reply.code(204).send();
  });

  app.patch('/api/printers/:name', { schema: renamePrinterSchema }, async (request, reply) => {
    await cups.renamePrinter(request.params.name, request.body.label);
    return reply.code(204).send();
  });

  app.get('/api/printers/:name/options', async (request) => {
    return cups.getPrinterOptions(request.params.name);
  });

  app.get('/api/printers/:name/supplies', async (request) => {
    return { supplies: await cups.getSupplies(request.params.name) };
  });

  app.get('/api/print/defaults', async () => ({ printers: await printDefaults.get() }));

  app.put('/api/print/defaults', { bodyLimit: MAX_DEFAULTS_BYTES }, async (request, reply) => {
    await printDefaults.set(request.body?.printer, request.body?.settings);
    return reply.code(204).send();
  });

  app.get('/api/history', async () => history.list());

  app.get('/api/history/status', async () => {
    const states = await cups.getJobStates();
    const { entries } = await history.list();
    const result = {};
    for (const entry of entries) {
      for (const job of entry.jobs) {
        result[job.cupsJobId] = states.get(job.cupsJobId) ?? { state: 'archived', message: '', pagesDone: null };
      }
    }
    return result;
  });

  const downloadOptions = { schema: historyFileSchema, attachValidation: true };

  app.get('/api/history/:id/files/:n', downloadOptions, async (request, reply) => {
    const { id } = request.params;
    const n = checkIndexParam(request);
    const filePath = await history.originalPath(id, n);
    const file = (await history.get(id)).files[n];
    return sendDownload(reply, filePath, file.mime || 'application/octet-stream', file.name);
  });

  app.get('/api/history/:id/jobs/:n', downloadOptions, async (request, reply) => {
    const { id } = request.params;
    const n = checkIndexParam(request);
    const filePath = await history.jobPath(id, n);
    const entry = await history.get(id);
    return sendDownload(reply, filePath, 'application/pdf', jobFilename(entry, n));
  });

  app.delete('/api/history/:id', async (request, reply) => {
    await history.remove(request.params.id);
    return reply.code(204).send();
  });

  app.delete('/api/history', async (request, reply) => {
    await history.removeAll();
    return reply.code(204).send();
  });

  app.post('/api/preview', { schema: jobSchema({ requirePrinter: false }) }, async (request, reply) => {
    const sources = await selectedSources();
    const pdf = await buildJobPdf(sources, effectiveLayout(request.body));
    return reply.type('application/pdf').send(pdf);
  });

  app.post('/api/print', { schema: jobSchema({ requirePrinter: true }) }, async (request, reply) => {
    const { printer, merge, copies, options } = request.body;
    const layout = effectiveLayout(request.body);
    const sources = await selectedSources({ withOriginals: true });
    const jobs = merge ? [sources] : sources.map((source) => [source]);

    const accepted = [];
    let failure = null;
    for (const jobSources of jobs) {
      try {
        const pdf = await buildJobPdf(jobSources, layout);
        const pageCount = await pdfPageCount(pdf);
        const { jobId } = await cups.printPdf(printer, pdf, options, copies);
        const files = jobSources.map((source) => ({ ...source.entry, content: source.original }));
        accepted.push({
          cupsJobId: jobId, pdf, pageCount, files,
        });
      } catch (err) {
        failure = err;
        break;
      }
    }
    if (accepted.length === 0) {
      throw failure;
    }

    const settings = {
      copies, merge, layout, options,
    };
    const historyId = await recordHistory(request, { printerName: printer, settings, accepted });
    // Without a history entry the files stay queued, so nothing is lost.
    if (historyId !== null) {
      const printedIds = accepted.flatMap((job) => job.files.map((file) => file.id));
      await store.removeMany(printedIds);
    }
    return printReply(reply, { accepted, failure, historyId });
  });

  // Sends the stored job PDFs again; the layout is already baked into them.
  app.post('/api/history/:id/reprint', async (request, reply) => {
    const { id } = request.params;
    const entry = await history.get(id);
    const printerName = entry.printer.name;
    if (!(await cups.printerExists(printerName))) {
      throw new PrinterMissingError(printerName);
    }
    const { copies, options } = entry.settings;

    const accepted = [];
    let failure = null;
    for (let n = 0; n < entry.jobs.length; n++) {
      const job = entry.jobs[n];
      try {
        const pdf = await fs.readFile(await history.jobPath(id, n));
        const { jobId } = await cups.printPdf(printerName, pdf, options, copies);
        const files = [];
        for (const i of job.fileIndexes) {
          files.push({ ...entry.files[i], sourcePath: await history.originalPath(id, i) });
        }
        accepted.push({
          cupsJobId: jobId, pdf, pageCount: job.pageCount, files,
        });
      } catch (err) {
        failure = err;
        break;
      }
    }
    if (accepted.length === 0) {
      throw failure;
    }

    const historyId = await recordHistory(request, {
      printerName, settings: entry.settings, accepted, reprintOf: id,
    });
    return printReply(reply, { accepted, failure, historyId });
  });
}
