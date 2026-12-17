import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

export const MAX_IMAGE_PIXELS = 100_000_000;

const NATIVE_IMAGE_EXTS = ['.jpg', '.jpeg', '.png'];
const SHARP_IMAGE_EXTS = ['.webp', '.tif', '.tiff', '.gif', '.bmp'];
const OFFICE_EXTS = [
  '.txt', '.doc', '.docx', '.odt', '.rtf',
  '.xls', '.xlsx', '.ods', '.csv',
  '.ppt', '.pptx', '.odp',
];

export class UnsupportedTypeError extends Error {
  constructor(filename) {
    super(`Unsupported file type: ${filename}`);
    this.name = 'UnsupportedTypeError';
  }
}

export class ConversionError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'ConversionError';
  }
}

// The PDF needs a password to open and none was given.
export class PasswordRequiredError extends ConversionError {
  constructor(cause) {
    super('PDF is password protected', cause);
    this.name = 'PasswordRequiredError';
  }
}

// A password was given but the PDF does not accept it.
export class PasswordWrongError extends ConversionError {
  constructor(cause) {
    super('Wrong PDF password', cause);
    this.name = 'PasswordWrongError';
  }
}

export async function toPdf(buffer, filename, password) {
  const ext = path.extname(filename).toLowerCase();

  if (ext === '.pdf') {
    return loadPdf(buffer, password);
  }
  if (NATIVE_IMAGE_EXTS.includes(ext)) {
    const metadata = await readImageMetadata(buffer);
    const image = { dpi: dpiOf(metadata) };
    if (metadata.orientation > 1) {
      return imageToPdf(await sharpConvert(sharp(buffer).rotate().jpeg()), '.jpg', image);
    }
    return imageToPdf(buffer, ext, image);
  }
  if (SHARP_IMAGE_EXTS.includes(ext) || (ext === '.heic' && sharpSupportsHeic())) {
    const metadata = await readImageMetadata(buffer);
    const image = { dpi: dpiOf(metadata) };
    return imageToPdf(await sharpConvert(sharp(buffer).rotate().png()), '.png', image);
  }
  if (OFFICE_EXTS.includes(ext)) {
    return loadPdf(await enqueueSoffice(buffer, ext));
  }
  throw new UnsupportedTypeError(filename);
}

// pdf-lib ignores byteOffset on pooled Buffers; new Uint8Array(buffer) is an unpooled copy.
// Encrypted PDFs (e.g. owner-password restrictions only) are decrypted first, so later stages get a plain file.
async function loadPdf(buffer, password) {
  let pdf = Buffer.from(buffer);
  let doc;
  try {
    try {
      doc = await PDFDocument.load(new Uint8Array(pdf));
    } catch (err) {
      if (!isEncryptedError(err)) throw err;
      pdf = await decryptPdf(pdf, password);
      doc = await PDFDocument.load(new Uint8Array(pdf));
    }
  } catch (err) {
    if (err instanceof ConversionError) throw err;
    throw new ConversionError('Could not read PDF', err);
  }
  return { pdf, pageCount: doc.getPageCount(), image: null };
}

// pdf-lib's EncryptedPDFError is not a distinguishable class at runtime, so match the message.
function isEncryptedError(err) {
  return /is encrypted/.test(err.message);
}

// Strips encryption with qpdf (no shell). qpdf cannot read stdin, so the input goes through a private temp dir.
// The password is passed to qpdf on stdin (never argv, env or a file) and is never put into an error.
// Throws PasswordRequiredError / PasswordWrongError when the password is the problem;
// any other failure (e.g. qpdf missing) is a plain ConversionError.
async function decryptPdf(buffer, password) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-decrypt-'));
  try {
    const inputPath = path.join(tmpDir, 'input.pdf');
    await fs.writeFile(inputPath, buffer);
    // The password goes to qpdf on stdin ("--password-file=-"): never argv, env or disk.
    const args = ['--decrypt', inputPath, '-'];
    if (password) {
      args.unshift('--password-file=-');
    }
    const run = execFileAsync('qpdf', args, {
      encoding: 'buffer',
      timeout: 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: buffer.length * 2,
    });
    // If qpdf is missing or exits early, writing to stdin emits EPIPE; the run promise reports the failure.
    run.child.stdin.on('error', () => {});
    run.child.stdin.end(password ? `${password}\n` : '');
    const { stdout } = await run;
    return stdout;
  } catch (err) {
    // qpdf exit code 3 means "succeeded with warnings".
    if (err.code === 3 && err.stdout?.length > 0) return err.stdout;
    if (String(err.stderr).includes('invalid password')) {
      throw password ? new PasswordWrongError() : new PasswordRequiredError();
    }
    throw new ConversionError('Could not read PDF', err);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function readImageMetadata(buffer) {
  let metadata;
  try {
    // Header-only read; our own MAX_IMAGE_PIXELS check below applies instead.
    metadata = await sharp(buffer, { limitInputPixels: false }).metadata();
  } catch (err) {
    throw new ConversionError('Could not read image', err);
  }
  if (metadata.width * metadata.height > MAX_IMAGE_PIXELS) {
    throw new ConversionError(`Image too large: ${metadata.width}x${metadata.height}`);
  }
  return metadata;
}

// Density is read from the original upload, since re-encoding may drop it.
// libvips and cameras report 72 as the "no info" default, so 72 means unknown (job.js then assumes 300 dpi).
function dpiOf(metadata) {
  const density = metadata.density;
  if (!density || density <= 0 || density === 72) return null;
  return Math.round(density);
}

async function imageToPdf(buffer, ext, image) {
  const doc = await PDFDocument.create();
  let embedded;
  try {
    if (ext === '.png') {
      embedded = await doc.embedPng(new Uint8Array(buffer));
    } else {
      embedded = await doc.embedJpg(new Uint8Array(buffer));
    }
  } catch (err) {
    throw new ConversionError('Could not read image', err);
  }
  // 1 px = 1 pt, i.e. the image at 72 dpi.
  const page = doc.addPage([embedded.width, embedded.height]);
  page.drawImage(embedded, { x: 0, y: 0, width: embedded.width, height: embedded.height });
  return { pdf: Buffer.from(await doc.save()), pageCount: 1, image };
}

async function sharpConvert(pipeline) {
  try {
    return await pipeline.toBuffer();
  } catch (err) {
    throw new ConversionError('Could not read image', err);
  }
}

function sharpSupportsHeic() {
  const heif = sharp.format.heif;
  return Boolean(heif && heif.input.fileSuffix?.includes('.heic'));
}

const MACRO_SECURITY_XCU = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
</oor:items>
`;

// Private (mkdtemp = 0700) LibreOffice profile, created once on first use.
// A failed creation is not cached, so the next conversion retries it.
let profileUrlPromise;

function getProfileUrl() {
  if (!profileUrlPromise) {
    profileUrlPromise = createProfile().catch((err) => {
      profileUrlPromise = undefined;
      throw err;
    });
  }
  return profileUrlPromise;
}

async function createProfile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-lo-profile-'));
  await fs.mkdir(path.join(dir, 'user'));
  await fs.writeFile(path.join(dir, 'user', 'registrymodifications.xcu'), MACRO_SECURITY_XCU);
  return pathToFileURL(dir).href;
}

// soffice cannot run concurrently with a shared profile, so calls are serialized.
let sofficeQueue = Promise.resolve();

function enqueueSoffice(buffer, ext) {
  const run = sofficeQueue.then(() => runSoffice(buffer, ext));
  sofficeQueue = run.catch(() => {});
  return run;
}

async function runSoffice(buffer, ext) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-convert-'));
  try {
    const inputPath = path.join(tmpDir, `input${ext}`);
    await fs.writeFile(inputPath, buffer);
    const args = [
      `-env:UserInstallation=${await getProfileUrl()}`,
      '--headless',
      '--convert-to', 'pdf',
      '--outdir', tmpDir,
      inputPath,
    ];
    try {
      await runWithTimeout(sofficeBin(), args, sofficeTimeoutMs());
      return await fs.readFile(path.join(tmpDir, 'input.pdf'));
    } catch (err) {
      throw new ConversionError('Document conversion failed', err);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

// Read at call time so tests can override them.
function sofficeBin() {
  return process.env.SOFFICE_BIN || 'soffice';
}

function sofficeTimeoutMs() {
  return Number(process.env.SOFFICE_TIMEOUT_MS) || 120_000;
}

// soffice forks soffice.bin, so on timeout the whole process group is killed,
// otherwise the orphaned soffice.bin would block later conversions.
function runWithTimeout(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Group already gone.
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${command} timed out after ${timeoutMs} ms`));
      } else if (code !== 0) {
        reject(new Error(`${command} exited with code ${code ?? signal}`));
      } else {
        resolve();
      }
    });
  });
}
