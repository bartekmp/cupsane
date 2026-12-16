import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const LIST_TIMEOUT_MS = 30_000;
const SCAN_TIMEOUT_MS = 300_000;

// The net backend always connects to the `sane-port` service (6566);
// net.conf has no per-host port syntax.
const SANE_NET_PORT = 6566;

const STANDARD_RESOLUTIONS = [75, 100, 150, 200, 300, 600];
const MAX_RESOLUTION = 600;
const PREVIEW_DPI = 100;
// Paper presets (A4 = 297 mm) may slightly exceed the bed (HP: 296.926 mm);
// such areas are accepted and clamped to the bed.
const AREA_TOLERANCE_MM = 1;
// Far edges stay this far inside the reported maximum: SANE fixed-point rounding can push an
// exact-maximum value just past the device limit, and hpaio then rejects it ("Invalid argument").
const EDGE_MARGIN_MM = 0.05;

// A real TAB separates the id from the label; device ids never contain one.
const DEVICE_LIST_FORMAT = '%d\t%v %m%n';

export class ScannerUnreachableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScannerUnreachableError';
  }
}

export class ScannerBusyError extends Error {
  constructor(message = 'Scanner is busy') {
    super(message);
    this.name = 'ScannerBusyError';
  }
}

export class ScanSettingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScanSettingError';
  }
}

export async function writeSaneConfig(dir, { backend = 'net', host, port, connectTimeoutS = 5 } = {}) {
  if (backend === 'net' && port !== undefined && Number(port) !== SANE_NET_PORT) {
    throw new Error(`SANE net backend only supports port ${SANE_NET_PORT}, got ${port}`);
  }
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'dll.conf'), `${backend}\n`);
  if (backend === 'net') {
    await fs.writeFile(path.join(dir, 'net.conf'), `connect_timeout = ${connectTimeoutS}\n${host}\n`);
  }
}

export function parseDeviceList(stdout) {
  const devices = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const [id, label = ''] = line.split('\t');
    devices.push({ id: id.trim(), label: label.trim() || id.trim() });
  }
  return devices;
}

// Reads `scanimage -A` lines like `    --mode Gray|Color [Gray]` into
// { name: { constraint, defaultValue } }. Inactive options are left out.
function readOptionLines(stdout) {
  const options = {};
  const pattern = /^\s+(--[a-z][\w-]*|-[ltxy])(?:\[=\([^)]*\)\])?\s+(.+?)\s+\[([^\]]*)\]\s*$/;
  for (const line of stdout.split('\n')) {
    const match = line.match(pattern);
    if (!match) {
      continue;
    }
    const [, flag, constraint, defaultValue] = match;
    if (defaultValue === 'inactive') {
      continue;
    }
    const name = flag.replace(/^-+/, '');
    options[name] = { constraint, defaultValue };
  }
  return options;
}

// `-1000..1000` or `0..215.9mm (in steps of 1)` -> { min, max }; null if not a range.
function parseRange(constraint) {
  const match = constraint.match(/^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)/);
  if (!match) {
    return null;
  }
  return { min: Number(match[1]), max: Number(match[2]) };
}

function parseList(constraint) {
  return constraint.split('|');
}

function parseResolutions(constraint) {
  const range = parseRange(constraint);
  if (range) {
    return STANDARD_RESOLUTIONS.filter((dpi) => dpi >= range.min && dpi <= range.max);
  }
  const values = parseList(constraint).map((value) => parseFloat(value));
  return values.filter((dpi) => dpi <= MAX_RESOLUTION);
}

function pickDefault(values, deviceDefault) {
  if (values.includes(deviceDefault)) {
    return deviceDefault;
  }
  return values[0] ?? null;
}

export function parseOptions(stdout) {
  const options = readOptionLines(stdout);

  const sources = options.source ? parseList(options.source.constraint) : null;
  const modes = options.mode ? parseList(options.mode.constraint) : [];
  const resolutions = options.resolution ? parseResolutions(options.resolution.constraint) : [];
  const maxWidthMm = options.x ? parseRange(options.x.constraint).max : 0;
  const maxHeightMm = options.y ? parseRange(options.y.constraint).max : 0;
  const brightness = options.brightness ? parseRange(options.brightness.constraint) : null;
  const contrast = options.contrast ? parseRange(options.contrast.constraint) : null;

  const defaults = {
    source: sources ? pickDefault(sources, options.source.defaultValue) : null,
    mode: pickDefault(modes, options.mode?.defaultValue),
    resolution: pickDefault(resolutions, Number(options.resolution?.defaultValue)),
  };

  return { sources, modes, resolutions, maxWidthMm, maxHeightMm, brightness, contrast, defaults };
}

// Maps a failed scanimage run to an error class from its stderr.
function classifyFailure(stderr) {
  if (/Device busy/i.test(stderr)) {
    return new ScannerBusyError(stderr);
  }
  if (/open of device .* failed|Error during device I\/O/i.test(stderr)) {
    return new ScannerUnreachableError(stderr);
  }
  return new Error(stderr || 'scanimage failed');
}

// Runs scanimage with SANE_CONFIG_DIR = configDir. Resolves binary stdout.
export function runScanimage(args, { configDir, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn('scanimage', args, {
      env: { ...process.env, SANE_CONFIG_DIR: configDir, LANG: 'C', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks = [];
    let stderr = '';
    let spawnError = null;
    let timedOut = false;
    child.stdout.on('data', (chunk) => { chunks.push(chunk); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => { spawnError = err; });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new ScannerUnreachableError(`scanimage timed out after ${timeoutMs} ms`));
        return;
      }
      if (spawnError) {
        reject(spawnError);
        return;
      }
      if (code !== 0) {
        reject(classifyFailure(stderr.trim()));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

function assertInRange(name, value, range) {
  if (value === undefined) {
    return;
  }
  if (!range) {
    throw new ScanSettingError(`${name} is not supported by this scanner`);
  }
  if (typeof value !== 'number' || value < range.min || value > range.max) {
    throw new ScanSettingError(`${name} must be between ${range.min} and ${range.max}`);
  }
}

function validateArea(area, options) {
  if (!area) {
    throw new ScanSettingError('area is required');
  }
  const { x, y, width, height } = area;
  const numbers = [x, y, width, height];
  if (!numbers.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new ScanSettingError('area must have numeric x, y, width and height');
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0) {
    throw new ScanSettingError('area must be inside the scanner bed');
  }
  // The origin itself must be on the bed; only the far edges get the tolerance.
  if (x >= options.maxWidthMm || y >= options.maxHeightMm) {
    throw new ScanSettingError('area must be inside the scanner bed');
  }
  if (x + width > options.maxWidthMm + AREA_TOLERANCE_MM
    || y + height > options.maxHeightMm + AREA_TOLERANCE_MM) {
    throw new ScanSettingError('area must be inside the scanner bed');
  }
}

// Checks everything except resolution and area, which preview overrides.
function validateImageSettings(settings, options) {
  if (settings.source !== undefined) {
    if (!options.sources || !options.sources.includes(settings.source)) {
      throw new ScanSettingError(`unsupported source: ${settings.source}`);
    }
  }
  if (!options.modes.includes(settings.mode)) {
    throw new ScanSettingError(`unsupported mode: ${settings.mode}`);
  }
  assertInRange('brightness', settings.brightness, options.brightness);
  assertInRange('contrast', settings.contrast, options.contrast);
}

function validateSettings(settings, options) {
  validateImageSettings(settings, options);
  if (!options.resolutions.includes(settings.resolution)) {
    throw new ScanSettingError(`unsupported resolution: ${settings.resolution}`);
  }
  validateArea(settings.area, options);
}

// Rounds to 0.001 mm so float noise does not reach the scanimage args.
function roundMm(value) {
  return Math.round(value * 1000) / 1000;
}

function clampAreaToBed(area, options) {
  return {
    x: area.x,
    y: area.y,
    width: roundMm(Math.min(area.width, options.maxWidthMm - EDGE_MARGIN_MM - area.x)),
    height: roundMm(Math.min(area.height, options.maxHeightMm - EDGE_MARGIN_MM - area.y)),
  };
}

function buildScanArgs(id, settings, options) {
  const area = clampAreaToBed(settings.area, options);
  // The source goes first: hpaio resets the resolution to its default when the
  // source is set after it, and the scan then comes out at 75 dpi.
  const args = ['-d', id];
  if (settings.source !== undefined) {
    args.push('--source', settings.source);
  }
  args.push(
    '--format=png',
    '--mode', settings.mode,
    '--resolution', String(settings.resolution),
    '-l', String(area.x),
    '-t', String(area.y),
    '-x', String(area.width),
    '-y', String(area.height),
  );
  if (settings.brightness !== undefined) {
    args.push('--brightness', String(settings.brightness));
  }
  if (settings.contrast !== undefined) {
    args.push('--contrast', String(settings.contrast));
  }
  return args;
}

export function createScanner({ configDir, run = runScanimage }) {
  let cachedDevices = null;
  const cachedOptions = new Map();
  let busy = false;

  async function fetchDevices() {
    const stdout = await run(['-f', DEVICE_LIST_FORMAT], { configDir, timeoutMs: LIST_TIMEOUT_MS });
    const devices = parseDeviceList(stdout.toString('utf8'));
    // An empty list is not cached, so a scanner that comes back is seen without a refresh.
    cachedDevices = devices.length > 0 ? devices : null;
    return devices;
  }

  async function listDevices({ refresh = false } = {}) {
    if (cachedDevices && !refresh) {
      return cachedDevices;
    }
    if (refresh) {
      cachedOptions.clear();
    }
    return fetchDevices();
  }

  // Only listed devices reach scanimage: this bounds the options cache and
  // keeps arbitrary net hosts out. A device missing from the cached list may
  // be new, so the list is fetched again before rejecting it.
  async function checkDevice(id) {
    const isListed = (devices) => devices.some((device) => device.id === id);
    if (cachedDevices && isListed(cachedDevices)) {
      return;
    }
    const devices = await fetchDevices();
    if (devices.length === 0) {
      throw new ScannerUnreachableError('No scanner found');
    }
    if (!isListed(devices)) {
      throw new ScanSettingError(`unknown device: ${id}`);
    }
  }

  async function getOptions(id) {
    if (cachedOptions.has(id)) {
      return cachedOptions.get(id);
    }
    await checkDevice(id);
    const stdout = await run(['-A', '-d', id], { configDir, timeoutMs: LIST_TIMEOUT_MS });
    const options = parseOptions(stdout.toString('utf8'));
    cachedOptions.set(id, options);
    return options;
  }

  // One scan at a time: `busy` is set before the first await.
  async function withLock(work) {
    if (busy) {
      throw new ScannerBusyError();
    }
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  }

  function scan(id, settings) {
    return withLock(async () => {
      const options = await getOptions(id);
      validateSettings(settings, options);
      const png = await run(buildScanArgs(id, settings, options), { configDir, timeoutMs: SCAN_TIMEOUT_MS });
      return { png, dpi: settings.resolution };
    });
  }

  function preview(id, settings) {
    return withLock(async () => {
      const options = await getOptions(id);
      validateImageSettings(settings, options);
      const previewSettings = {
        ...settings,
        resolution: PREVIEW_DPI,
        area: { x: 0, y: 0, width: options.maxWidthMm, height: options.maxHeightMm },
      };
      const png = await run(buildScanArgs(id, previewSettings, options), { configDir, timeoutMs: SCAN_TIMEOUT_MS });
      return { png, dpi: PREVIEW_DPI };
    });
  }

  function isBusy() {
    return busy;
  }

  return { listDevices, getOptions, scan, preview, isBusy };
}
