import sharp from 'sharp';
import { MAX_IMAGE_PIXELS } from '../convert.js';

export const DEFAULT_EDITS = Object.freeze({
  rotate: 0,
  flipH: false,
  flipV: false,
  crop: null,
  brightness: 0,
  contrast: 0,
  filters: Object.freeze([]),
});

export const FILTERS = Object.freeze(['auto-level', 'auto-contrast', 'more-contrast', 'threshold', 'blur']);

const ROTATIONS = [0, 90, 180, 270];
const CROP_KEYS = ['x', 'y', 'width', 'height'];
const MORE_CONTRAST = 1.3;
// Absorbs float noise in client-computed fractions (e.g. 0.1 + 0.9000000000000001).
const CROP_TOLERANCE = 1e-6;

export class InvalidEditError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidEditError';
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkLevel(name, value) {
  if (!Number.isInteger(value) || value < -100 || value > 100) {
    throw new InvalidEditError(`${name} must be an integer between -100 and 100`);
  }
}

function checkCrop(crop) {
  if (crop === null) return;
  if (!isPlainObject(crop)) throw new InvalidEditError('crop must be an object or null');
  for (const key of Object.keys(crop)) {
    if (!CROP_KEYS.includes(key)) throw new InvalidEditError(`Unknown crop key: ${key}`);
  }
  for (const key of CROP_KEYS) {
    const value = crop[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new InvalidEditError(`crop.${key} must be a number between 0 and 1`);
    }
  }
  if (crop.width <= 0 || crop.height <= 0) {
    throw new InvalidEditError('crop width and height must be greater than 0');
  }
  if (crop.x + crop.width > 1 + CROP_TOLERANCE || crop.y + crop.height > 1 + CROP_TOLERANCE) {
    throw new InvalidEditError('crop must lie inside the image');
  }
}

function checkFilters(filters) {
  if (!Array.isArray(filters)) throw new InvalidEditError('filters must be an array');
  for (const filter of filters) {
    if (!FILTERS.includes(filter)) throw new InvalidEditError(`Unknown filter: ${filter}`);
  }
  if (new Set(filters).size !== filters.length) {
    throw new InvalidEditError('filters must not repeat');
  }
}

export function validateEdits(input) {
  if (!isPlainObject(input)) throw new InvalidEditError('edits must be an object');
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULT_EDITS, key)) throw new InvalidEditError(`Unknown edit: ${key}`);
  }
  const edits = { ...DEFAULT_EDITS, ...input };

  if (!ROTATIONS.includes(edits.rotate)) throw new InvalidEditError('rotate must be 0, 90, 180 or 270');
  if (typeof edits.flipH !== 'boolean') throw new InvalidEditError('flipH must be a boolean');
  if (typeof edits.flipV !== 'boolean') throw new InvalidEditError('flipV must be a boolean');
  checkCrop(edits.crop);
  checkLevel('brightness', edits.brightness);
  checkLevel('contrast', edits.contrast);
  checkFilters(edits.filters);

  return {
    ...edits,
    crop: edits.crop === null ? null : { ...edits.crop },
    filters: [...edits.filters],
  };
}

function open(input, options = {}) {
  return sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, ...options });
}

// sharp reorders operations inside one pipeline, so every step runs in its
// own pipeline and hands raw pixels to the next one. This keeps the edit
// order exactly as listed in renderPage.
async function step(image, operation) {
  const { data, info } = await operation(image).raw().toBuffer({ resolveWithObject: true });
  return open(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
}

// Fractions of the raw image to an integer pixel region inside its bounds.
function cropRegion(crop, width, height) {
  const left = Math.min(Math.round(crop.x * width), width - 1);
  const top = Math.min(Math.round(crop.y * height), height - 1);
  const regionWidth = Math.max(1, Math.min(Math.round(crop.width * width), width - left));
  const regionHeight = Math.max(1, Math.min(Math.round(crop.height * height), height - top));
  return { left, top, width: regionWidth, height: regionHeight };
}

function applyFilter(image, filter) {
  switch (filter) {
    case 'auto-level':
      return image.normalise();
    case 'auto-contrast':
      return image.normalise({ lower: 2, upper: 98 });
    case 'more-contrast':
      return image.linear(MORE_CONTRAST, 128 * (1 - MORE_CONTRAST));
    case 'threshold':
      return image.greyscale().threshold(128);
    case 'blur':
      return image.blur(1);
    default:
      throw new InvalidEditError(`Unknown filter: ${filter}`);
  }
}

export async function renderPage(rawPng, edits, { maxDimension } = {}) {
  let image = open(rawPng);

  let region = null;
  if (edits.crop) {
    const { width, height } = await image.metadata();
    region = cropRegion(edits.crop, width, height);
  }

  // Thumbnails shrink right after the crop, so the later steps work on small
  // pixels. A square "inside" box fits the same way before or after rotation.
  // sharp keeps extract-before-resize in one pipeline.
  if (region || maxDimension) {
    image = await step(image, (img) => {
      if (region) img.extract(region);
      if (maxDimension) img.resize(maxDimension, maxDimension, { fit: 'inside', withoutEnlargement: true });
      return img;
    });
  }

  if (edits.rotate !== 0) {
    image = await step(image, (img) => img.rotate(edits.rotate));
  }

  if (edits.flipV || edits.flipH) {
    image = await step(image, (img) => {
      if (edits.flipV) img.flip();
      if (edits.flipH) img.flop();
      return img;
    });
  }

  if (edits.brightness !== 0 || edits.contrast !== 0) {
    const a = (100 + edits.contrast) / 100;
    const b = edits.brightness * 1.28 + 128 * (1 - a);
    image = await step(image, (img) => img.linear(a, b));
  }

  for (const filter of edits.filters) {
    image = await step(image, (img) => applyFilter(img, filter));
  }

  return image.png().toBuffer();
}
