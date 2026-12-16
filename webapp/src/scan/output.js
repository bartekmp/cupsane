import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { MAX_IMAGE_PIXELS } from '../convert.js';

// Allowed quality values per format; the first entry is the default.
export const FORMATS = Object.freeze({
  pdf: Object.freeze(['high', 'medium', 'low', 'lossless']),
  jpeg: Object.freeze(['high', 'medium', 'low']),
  png: Object.freeze([]),
  tiff: Object.freeze(['none', 'lzw']),
  'pdf-ocr': Object.freeze([]),
  txt: Object.freeze([]),
});

export const JPEG_QUALITY = Object.freeze({ high: 92, medium: 80, low: 60 });

const OCR_FORMATS = ['pdf-ocr', 'txt'];
const POINTS_PER_INCH = 72;
const TESSERACT_TIMEOUT_PER_PAGE_MS = 60_000;

export class InvalidFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidFormatError';
  }
}

export class OcrUnavailableError extends Error {
  constructor() {
    super('OCR is not available');
    this.name = 'OcrUnavailableError';
  }
}

export function hasTesseract() {
  return new Promise((resolve) => {
    const child = spawn('tesseract', ['--version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

// Checks a save request before any page is rendered. Returns the resolved quality.
export function checkOutputRequest({ format, quality, ocrAvailable }) {
  const resolvedQuality = resolveQuality(format, quality);
  if (OCR_FORMATS.includes(format) && !ocrAvailable) {
    throw new OcrUnavailableError();
  }
  return resolvedQuality;
}

export async function buildOutputs(pages, { format, quality, ocrLang, ocrAvailable }) {
  const resolvedQuality = checkOutputRequest({ format, quality, ocrAvailable });

  switch (format) {
    case 'pdf':
      return [await buildPdf(pages, resolvedQuality)];
    case 'jpeg':
      return eachPage(pages, (page) => buildJpeg(page, resolvedQuality));
    case 'png':
      return eachPage(pages, (page) => buildPng(page));
    case 'tiff':
      return eachPage(pages, (page) => buildTiff(page, resolvedQuality));
    case 'pdf-ocr':
      return [await runOcr(pages, ocrLang, 'pdf')];
    case 'txt':
      return [await runOcr(pages, ocrLang, 'txt')];
  }
}

// One page at a time: a 600 dpi page decodes to ~100 MB of pixels.
async function eachPage(pages, build) {
  const outputs = [];
  for (const page of pages) {
    outputs.push(await build(page));
  }
  return outputs;
}

function resolveQuality(format, quality) {
  if (!Object.hasOwn(FORMATS, format)) {
    throw new InvalidFormatError(`Unknown format: ${format}`);
  }
  const allowed = FORMATS[format];
  if (quality === undefined) {
    return allowed[0];
  }
  if (!allowed.includes(quality)) {
    throw new InvalidFormatError(`Unknown quality for ${format}: ${quality}`);
  }
  return quality;
}

function image(png) {
  return sharp(png, { limitInputPixels: MAX_IMAGE_PIXELS });
}

async function buildPdf(pages, quality) {
  const doc = await PDFDocument.create();
  for (const page of pages) {
    let embedded;
    if (quality === 'lossless') {
      embedded = await doc.embedPng(new Uint8Array(page.png));
    } else {
      const jpeg = await image(page.png).jpeg({ quality: JPEG_QUALITY[quality] }).toBuffer();
      embedded = await doc.embedJpg(new Uint8Array(jpeg));
    }
    const width = (embedded.width / page.dpi) * POINTS_PER_INCH;
    const height = (embedded.height / page.dpi) * POINTS_PER_INCH;
    const pdfPage = doc.addPage([width, height]);
    pdfPage.drawImage(embedded, { x: 0, y: 0, width, height });
  }
  return {
    ext: 'pdf',
    mime: 'application/pdf',
    buffer: Buffer.from(await doc.save()),
    pageCount: pages.length,
  };
}

async function buildJpeg(page, quality) {
  const buffer = await image(page.png)
    .withMetadata({ density: page.dpi })
    .jpeg({ quality: JPEG_QUALITY[quality] })
    .toBuffer();
  return { ext: 'jpg', mime: 'image/jpeg', buffer, pageCount: 1 };
}

async function buildPng(page) {
  const buffer = await image(page.png).withMetadata({ density: page.dpi }).png().toBuffer();
  return { ext: 'png', mime: 'image/png', buffer, pageCount: 1 };
}

async function buildTiff(page, quality) {
  const buffer = await image(page.png)
    .withMetadata({ density: page.dpi })
    .tiff({ compression: quality === 'lzw' ? 'lzw' : 'none' })
    .toBuffer();
  return { ext: 'tif', mime: 'image/tiff', buffer, pageCount: 1 };
}

// tesseract reads a list file (one image path per line) and writes one combined
// PDF or text (pages separated by \f) to stdout. Each page PNG carries its dpi.
async function runOcr(pages, ocrLang, tesseractFormat) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-ocr-'));
  try {
    const imagePaths = [];
    for (const [index, page] of pages.entries()) {
      const imagePath = path.join(tmpDir, `page-${index + 1}.png`);
      await image(page.png).withMetadata({ density: page.dpi }).png().toFile(imagePath);
      imagePaths.push(imagePath);
    }
    const listPath = path.join(tmpDir, 'pages.txt');
    await fs.writeFile(listPath, imagePaths.join('\n') + '\n');

    const args = [listPath, 'stdout', '-l', ocrLang, tesseractFormat];
    const timeoutMs = TESSERACT_TIMEOUT_PER_PAGE_MS * pages.length;
    const buffer = await runTesseract(args, timeoutMs);

    if (tesseractFormat === 'pdf') {
      return { ext: 'pdf', mime: 'application/pdf', buffer, pageCount: pages.length };
    }
    return { ext: 'txt', mime: 'text/plain; charset=utf-8', buffer, pageCount: pages.length };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function runTesseract(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn('tesseract', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    let stderr = '';
    let timedOut = false;

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`tesseract timed out after ${timeoutMs} ms`));
      } else if (code !== 0) {
        reject(new Error(`tesseract exited with code ${code ?? signal}: ${stderr.trim()}`));
      } else {
        resolve(Buffer.concat(stdout));
      }
    });
  });
}
