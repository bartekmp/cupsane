import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const ERROR_CODES = [
  'unsupported_type', 'conversion_failed', 'too_large', 'range_invalid', 'not_found',
  'order_mismatch', 'nothing_selected', 'cups_error', 'invalid_request', 'internal',
  'password_required', 'password_wrong', 'printer_missing', 'scanner_busy', 'scanner_unreachable', 'ocr_unavailable',
];

async function loadDict(lang) {
  const url = new URL(`../public/i18n/${lang}.json`, import.meta.url);
  return JSON.parse(await fs.readFile(url, 'utf8'));
}

test('en and pl have identical key sets', async () => {
  const en = Object.keys(await loadDict('en')).sort();
  const pl = Object.keys(await loadDict('pl')).sort();
  assert.deepEqual(pl, en);
});

test('every API error code has a translation', async () => {
  for (const lang of ['en', 'pl']) {
    const dict = await loadDict(lang);
    for (const code of ERROR_CODES) {
      assert.ok(dict[`error.${code}`], `${lang}: missing error.${code}`);
    }
  }
});

test('no translation is empty', async () => {
  for (const lang of ['en', 'pl']) {
    for (const [key, value] of Object.entries(await loadDict(lang))) {
      assert.ok(typeof value === 'string' && value.trim(), `${lang}: empty ${key}`);
    }
  }
});
