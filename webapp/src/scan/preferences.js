import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_TEXT_LENGTH = 500;
const MAX_DEVICES = 20;

function emptyPreferences() {
  return { lastDevice: '', devices: {} };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isString = (value) => typeof value === 'string';
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isStringOrNull = (value) => value === null || isString(value);

// Known keys of one scanner's settings (see public/scan/scan-settings.js) and their type checks.
const DEVICE_KEYS = {
  source: isStringOrNull,
  mode: isString,
  resolution: isNumber,
  format: isString,
  quality: isStringOrNull,
};
const AREA_KEYS = {
  preset: isString,
  x: isNumber,
  y: isNumber,
  width: isNumber,
  height: isNumber,
};

// Copies the known keys that have the right type, drops everything else.
function pickKnownKeys(input, checks) {
  const picked = {};
  for (const [key, isValid] of Object.entries(checks)) {
    if (isValid(input[key])) {
      picked[key] = input[key];
    }
  }
  return picked;
}

function sanitizeDevice(input) {
  const device = pickKnownKeys(input, DEVICE_KEYS);
  if (isPlainObject(input.area)) {
    device.area = pickKnownKeys(input.area, AREA_KEYS);
  }
  return device;
}

// Returns clean preferences, or null when the shape is wrong.
export function sanitizePreferences(input) {
  if (!isPlainObject(input) || !isPlainObject(input.devices)) {
    return null;
  }
  const lastDevice = input.lastDevice ?? '';
  const ids = Object.keys(input.devices);
  if (!isString(lastDevice) || lastDevice.length > MAX_TEXT_LENGTH || ids.length > MAX_DEVICES) {
    return null;
  }
  const devices = [];
  for (const id of ids) {
    if (id.length > MAX_TEXT_LENGTH || !isPlainObject(input.devices[id])) {
      return null;
    }
    devices.push([id, sanitizeDevice(input.devices[id])]);
  }
  // fromEntries defines own properties, so an id like "__proto__" stays harmless.
  return { lastDevice, devices: Object.fromEntries(devices) };
}

// Scan settings kept on the server (one JSON file), so every browser sees the same ones.
export function createPreferences(dataDir) {
  const filePath = path.join(dataDir, 'scan-preferences.json');

  // Writes run one after another through this promise chain.
  let chain = Promise.resolve();
  function exclusive(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  // A missing or corrupt file is the same as no preferences yet.
  async function get() {
    try {
      return sanitizePreferences(JSON.parse(await fs.readFile(filePath, 'utf8'))) ?? emptyPreferences();
    } catch {
      return emptyPreferences();
    }
  }

  function set(preferences) {
    return exclusive(async () => {
      const tmpPath = `${filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(preferences));
      await fs.rename(tmpPath, filePath);
    });
  }

  return { get, set };
}
