import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createStore } from './store.js';
import { toPdf } from './convert.js';
import { discoverPrinters } from './discovery.js';
import { createCups } from './cups.js';
import { createPrintDefaults } from './print-defaults.js';
import { createHistory } from './history.js';
import { describeRequester } from './requester.js';
import { registerErrorHandler, registerRoutes } from './routes.js';
import { createScanner, writeSaneConfig } from './scan/sane.js';
import { createBatch } from './scan/batch.js';
import { createLibrary } from './scan/library.js';
import { createScanDefaults } from './scan/preferences.js';
import { hasTesseract } from './scan/output.js';
import { registerScanRoutes } from './scan/routes.js';

const SWEEP_INTERVAL_MS = 3600e3;

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const NODE_MODULES = new URL('../node_modules/', import.meta.url);

// Third-party browser assets served straight from node_modules (no CDN, no bundler).
const VENDOR_DIRS = {
  '/vendor/pdfjs/': 'pdfjs-dist/build/',
  '/vendor/beercss/': 'beercss/dist/cdn/',
};

function registerStatic(app) {
  app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' });
  for (const [prefix, dir] of Object.entries(VENDOR_DIRS)) {
    const root = fileURLToPath(new URL(dir, NODE_MODULES));
    app.register(fastifyStatic, { root, prefix, decorateReply: false });
  }

  // Entry URLs: the same page, the path only picks the starting module (client side).
  for (const entry of ['/print', '/print/', '/scan', '/scan/']) {
    app.get(entry, (request, reply) => reply.sendFile('index.html'));
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ code: 'not_found', message: `Route ${request.method} ${request.url} not found` });
    }
    return reply.code(404).type('text/plain').send('Not found');
  });
}

// A reverse proxy picks the starting module per hostname with this header.
function startModule(request, config) {
  const value = String(request.headers['x-cupsane-start'] || '').toLowerCase();
  return ['print', 'scan'].includes(value) && config.modules.includes(value) ? value : null;
}

export function buildApp(config, deps, { logger = false } = {}) {
  deps = { requester: describeRequester, ...deps };
  const app = Fastify({ logger });
  app.decorate('config', config);
  app.decorate('deps', deps);

  app.register(multipart);
  registerErrorHandler(app);

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/config', async (request) => ({
    modules: config.modules,
    ocr: deps.ocrAvailable === true,
    start: startModule(request, config),
  }));
  if (config.modules.includes('print')) {
    registerRoutes(app, config, deps);
  }
  if (config.modules.includes('scan')) {
    registerScanRoutes(app, config, deps);
  }
  registerStatic(app);

  return app;
}

function startRetentionSweep(store, retentionHours, log) {
  const maxAgeMs = retentionHours * 3600e3;
  const sweep = () => {
    store.sweep(maxAgeMs).catch((err) => log.error(err));
  };
  sweep();
  setInterval(sweep, SWEEP_INTERVAL_MS).unref();
}

function buildPrintDeps(config) {
  return {
    store: createStore(config.dataDir),
    convert: { toPdf },
    cups: createCups({ server: config.cupsServer }),
    history: createHistory(config.historyDir),
    printDefaults: createPrintDefaults(config.dataDir),
    discoverPrinters,
  };
}

async function buildScanDeps(config) {
  const saneConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-sane-'));
  await writeSaneConfig(saneConfigDir, { host: config.saneHost });
  return {
    scanner: createScanner({ configDir: saneConfigDir }),
    batch: createBatch(path.join(config.dataDir, 'scan-batch')),
    library: createLibrary(config.scansDir),
    scanDefaults: createScanDefaults(config.dataDir),
    ocrAvailable: await hasTesseract(),
  };
}

async function main() {
  const config = loadConfig();
  const printOn = config.modules.includes('print');
  const scanOn = config.modules.includes('scan');
  const deps = {
    ...(printOn ? buildPrintDeps(config) : {}),
    ...(scanOn ? await buildScanDeps(config) : {}),
  };
  const app = buildApp(config, deps, { logger: true });
  if (printOn) {
    startRetentionSweep(deps.store, config.retentionHours, app.log);
  }
  await app.listen({ port: config.port, host: '0.0.0.0' });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
