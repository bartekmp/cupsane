import path from 'node:path';
import { createDefaultsStore, isPlainObject, pickKnownKeys } from '../defaults-store.js';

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

export function sanitizeScanSettings(input) {
  const settings = pickKnownKeys(input, DEVICE_KEYS);
  if (isPlainObject(input.area)) {
    settings.area = pickKnownKeys(input.area, AREA_KEYS);
  }
  return settings;
}

// Default scan settings per scanner, shared by every user.
export function createScanDefaults(dataDir) {
  return createDefaultsStore({
    filePath: path.join(dataDir, 'scan-preferences.json'),
    collection: 'devices',
    sanitize: sanitizeScanSettings,
  });
}
