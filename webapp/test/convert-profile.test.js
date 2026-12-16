// Separate file: the LibreOffice profile is cached per process, and this test
// needs the first profile creation of the process.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { toPdf } from '../src/convert.js';

const SAMPLE_PDF = path.join(import.meta.dirname, 'fixtures', 'sample.pdf');

test('a failed profile creation is retried on the next conversion', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webapp-fake-soffice-'));
  const fakeBin = path.join(dir, 'soffice');
  // Args: -env:... --headless --convert-to pdf --outdir <dir> <input>
  await fs.writeFile(fakeBin, `#!/bin/sh\ncp "${SAMPLE_PDF}" "$6/input.pdf"\n`, { mode: 0o755 });

  const savedBin = process.env.SOFFICE_BIN;
  process.env.SOFFICE_BIN = fakeBin;
  const realMkdtemp = fs.mkdtemp;
  let profileFailures = 0;
  mock.method(fs, 'mkdtemp', async (prefix, ...rest) => {
    if (prefix.includes('webapp-lo-profile-') && profileFailures === 0) {
      profileFailures++;
      throw new Error('disk full');
    }
    return realMkdtemp(prefix, ...rest);
  });
  t.after(async () => {
    mock.restoreAll();
    if (savedBin === undefined) {
      delete process.env.SOFFICE_BIN;
    } else {
      process.env.SOFFICE_BIN = savedBin;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  await assert.rejects(toPdf(Buffer.from('hello'), 'a.txt'), /disk full/);
  const result = await toPdf(Buffer.from('hello'), 'a.txt');
  assert.equal(result.pageCount, 2);
});
