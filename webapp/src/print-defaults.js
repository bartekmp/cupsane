import path from 'node:path';
import { createDefaultsStore, isPlainObject, pickKnownKeys } from './defaults-store.js';

const ORIENTATIONS = ['auto', 'portrait', 'landscape'];
const MAX_MARGIN_MM = 50;
const IMAGES_PER_SHEET = [1, 2, 4];
const OPTION_KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_OPTION_VALUE_LENGTH = 100;
const MAX_OPTIONS = 30;

// Known keys of one printer's settings (see public/settings.js) and their type checks.
// Copies are deliberately not a setting.
const PRINTER_KEYS = {
  orientation: (value) => ORIENTATIONS.includes(value),
  marginMm: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_MARGIN_MM,
  fit: (value) => typeof value === 'boolean',
  imagesPerSheet: (value) => IMAGES_PER_SHEET.includes(value),
};

// Chosen value of each printer option: { Duplex: 'None', PageSize: 'A4' }.
function sanitizeOptionValues(input) {
  const entries = Object.entries(input)
    .filter(([key, value]) => OPTION_KEY_PATTERN.test(key)
      && typeof value === 'string' && value.length <= MAX_OPTION_VALUE_LENGTH)
    .slice(0, MAX_OPTIONS);
  return Object.fromEntries(entries);
}

export function sanitizePrintSettings(input) {
  const settings = pickKnownKeys(input, PRINTER_KEYS);
  if (isPlainObject(input.optionValues)) {
    settings.optionValues = sanitizeOptionValues(input.optionValues);
  }
  return settings;
}

// Default print settings per printer, shared by every user.
export function createPrintDefaults(dataDir) {
  return createDefaultsStore({
    filePath: path.join(dataDir, 'print-defaults.json'),
    collection: 'printers',
    sanitize: sanitizePrintSettings,
  });
}
