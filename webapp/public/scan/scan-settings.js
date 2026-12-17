// Scan settings: the browser's overrides per scanner (the last scanner too) are kept in
// localStorage; the server's defaults are in overrides.js terms. Pure functions, so they
// can be tested without a DOM.

const STORAGE_KEY = 'webapp.scan.overrides';

// UI copy of the server's save formats (src/scan/output.js FORMATS): format -> qualities.
export const SCAN_FORMATS = {
  pdf: ['high', 'medium', 'low', 'lossless'],
  jpeg: ['high', 'medium', 'low'],
  png: [],
  tiff: ['none', 'lzw'],
  'pdf-ocr': [],
  txt: [],
};

const OCR_FORMATS = ['pdf-ocr', 'txt'];

// Formats offered in the save panel; the OCR ones only when the server has tesseract.
export function saveFormats(ocr) {
  return Object.keys(SCAN_FORMATS).filter((format) => ocr || !OCR_FORMATS.includes(format));
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// scan-YYYY-MM-DD_HH-mm in local time, like the server's default name.
export function defaultScanName(date) {
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const time = `${pad2(date.getHours())}-${pad2(date.getMinutes())}`;
  return `scan-${day}_${time}`;
}

const DEFAULT_FORMAT = 'pdf';
const DEFAULT_AREA_PRESET = 'full';

// Paper sizes in mm; 'full' (the whole bed) and 'custom' have no fixed size.
const PAPER_AREAS = {
  a4: { width: 210, height: 297 },
  letter: { width: 215.9, height: 279.4 },
};

export const AREA_PRESETS = ['a4', 'letter', 'full', 'custom'];

function emptyOverrides() {
  return { lastDevice: '', devices: {} };
}

export function readScanOverrides(storage) {
  let parsed;
  try {
    parsed = JSON.parse(storage.getItem(STORAGE_KEY));
  } catch {
    return emptyOverrides();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyOverrides();
  }
  return {
    lastDevice: typeof parsed.lastDevice === 'string' ? parsed.lastDevice : '',
    devices: parsed.devices && typeof parsed.devices === 'object' ? parsed.devices : {},
  };
}

export function writeScanOverrides(storage, overrides) {
  storage.setItem(STORAGE_KEY, JSON.stringify(overrides));
}

// Id of the scanner to select: the last used one if it still exists, else the first ('' when none).
export function pickDevice(devices, lastDevice) {
  const last = devices.find((device) => device.id === lastDevice);
  const preferred = last ?? devices[0];
  return preferred?.id ?? '';
}

// One decimal is plenty for mm and avoids float noise like 205.90000000000001.
function roundMm(value) {
  return Math.round(value * 10) / 10;
}

// Area of a fixed preset ('a4', 'letter', 'full'), cut to the scanner bed.
export function presetArea(preset, options) {
  const paper = PAPER_AREAS[preset] ?? { width: options.maxWidthMm, height: options.maxHeightMm };
  return {
    preset,
    x: 0,
    y: 0,
    width: roundMm(Math.min(paper.width, options.maxWidthMm)),
    height: roundMm(Math.min(paper.height, options.maxHeightMm)),
  };
}

function isValidCustomArea(area, options) {
  const { x, y, width, height } = area;
  const numbers = [x, y, width, height];
  if (!numbers.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    return false;
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0) {
    return false;
  }
  return x < options.maxWidthMm && y < options.maxHeightMm;
}

// A custom area keeps its corner and is cut where it runs past the bed.
function clampCustomArea(area, options) {
  return {
    preset: 'custom',
    x: area.x,
    y: area.y,
    width: roundMm(Math.min(area.width, options.maxWidthMm - area.x)),
    height: roundMm(Math.min(area.height, options.maxHeightMm - area.y)),
  };
}

// A drawn or typed area as a custom preset cut to the bed; null when it is unusable.
export function customArea(area, options) {
  if (!isValidCustomArea(area, options)) {
    return null;
  }
  return clampCustomArea(area, options);
}

function restoreArea(savedArea, options) {
  const preset = savedArea?.preset;
  if (preset === 'custom') {
    const area = customArea(savedArea, options);
    if (area) {
      return area;
    }
  }
  if (preset !== 'custom' && AREA_PRESETS.includes(preset)) {
    return presetArea(preset, options);
  }
  return presetArea(DEFAULT_AREA_PRESET, options);
}

function pickChoice(choices, savedValue, defaultValue) {
  if (choices.includes(savedValue)) {
    return savedValue;
  }
  return choices.includes(defaultValue) ? defaultValue : choices[0];
}

// Saved settings of one scanner checked against what it offers now;
// anything it no longer offers falls back to the scanner's defaults.
export function restoreScanSettings(options, saved) {
  let source = null;
  if (options.sources) {
    source = pickChoice(options.sources, saved?.source, options.defaults.source);
  }
  const mode = pickChoice(options.modes, saved?.mode, options.defaults.mode);
  const resolution = pickChoice(options.resolutions, saved?.resolution, options.defaults.resolution);
  const area = restoreArea(saved?.area, options);

  const format = Object.hasOwn(SCAN_FORMATS, saved?.format) ? saved.format : DEFAULT_FORMAT;
  const qualities = SCAN_FORMATS[format];
  const quality = qualities.includes(saved?.quality) ? saved.quality : (qualities[0] ?? null);

  return { source, mode, resolution, area, format, quality };
}

// The scan request body's settings: no UI-only keys, and no source when the scanner has none.
export function scanRequestSettings(settings) {
  const { x, y, width, height } = settings.area;
  const request = {
    mode: settings.mode,
    resolution: settings.resolution,
    area: { x, y, width, height },
  };
  if (settings.source !== null) {
    request.source = settings.source;
  }
  return request;
}
