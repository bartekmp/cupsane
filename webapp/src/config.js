import path from 'node:path';

const KNOWN_MODULES = ['print', 'scan'];

export function parseModules(value) {
  const modules = value.split(',').map((name) => name.trim()).filter((name) => name !== '');
  if (modules.length === 0) {
    throw new Error('MODULES must list at least one module');
  }
  for (const name of modules) {
    if (!KNOWN_MODULES.includes(name)) {
      throw new Error(`Unknown module in MODULES: ${name}`);
    }
  }
  return modules;
}

export function loadConfig(env = process.env) {
  const maxUploadMb = Number(env.MAX_UPLOAD_MB ?? 50);
  const dataDir = env.DATA_DIR ?? '/data';

  return {
    port: Number(env.PORT ?? 8633),
    cupsServer: env.CUPS_SERVER ?? 'localhost:631',
    dataDir,
    historyDir: env.HISTORY_DIR ?? path.join(dataDir, 'history'),
    retentionHours: Number(env.RETENTION_HOURS ?? 72),
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    modules: parseModules(env.MODULES ?? 'print'),
    saneHost: env.SANE_HOST ?? 'localhost',
    scansDir: env.SCANS_DIR ?? path.join(dataDir, 'scans'),
    ocrLang: env.OCR_LANG ?? 'pol+eng',
  };
}
