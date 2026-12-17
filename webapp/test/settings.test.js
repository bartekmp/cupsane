import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readSettings, writeSettings, pickPrinter, restoreLayout, restoreOptionValues,
} from '../public/settings.js';
import { mergeSettings, withOverride, withoutOverride } from '../public/overrides.js';

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
  };
}

const DUPLEX = { key: 'Duplex', label: 'Duplex', default: 'None', choices: ['None', 'DuplexNoTumble'] };
const COLOR = { key: 'ColorModel', label: 'Color', default: 'RGB', choices: ['RGB', 'Gray'] };

test('readSettings returns empty settings when nothing or garbage is stored', () => {
  const empty = { lastPrinter: '', merge: true, printers: {} };
  assert.deepEqual(readSettings(fakeStorage()), empty);
  assert.deepEqual(readSettings(fakeStorage({ 'webapp.settings': '{oops' })), empty);
  assert.deepEqual(readSettings(fakeStorage({ 'webapp.settings': '[1]' })), empty);
});

test('writeSettings round-trips through readSettings', () => {
  const storage = fakeStorage();
  const settings = {
    lastPrinter: 'Office',
    merge: false,
    printers: { Office: { orientation: 'landscape', marginMm: 5, fit: false, optionValues: { Duplex: 'DuplexNoTumble' } } },
  };
  writeSettings(storage, settings);
  assert.deepEqual(readSettings(storage), settings);
});

test('pickPrinter prefers the last used printer, then the default, then the first', () => {
  const printers = [{ name: 'A', isDefault: false }, { name: 'B', isDefault: true }];
  assert.equal(pickPrinter(printers, 'A'), 'A');
  assert.equal(pickPrinter(printers, 'Gone'), 'B');
  assert.equal(pickPrinter([{ name: 'A', isDefault: false }], ''), 'A');
  assert.equal(pickPrinter([], 'A'), '');
});

test('restoreLayout uses saved values and falls back on invalid ones', () => {
  assert.deepEqual(
    restoreLayout({ orientation: 'portrait', marginMm: 10, fit: false }),
    { orientation: 'portrait', marginMm: 10, fit: false, imagesPerSheet: 1 },
  );
  assert.deepEqual(
    restoreLayout({ orientation: 'sideways', marginMm: 999, fit: 'yes' }),
    { orientation: 'auto', marginMm: 0, fit: true, imagesPerSheet: 1 },
  );
  assert.deepEqual(
    restoreLayout(undefined),
    { orientation: 'auto', marginMm: 0, fit: true, imagesPerSheet: 1 },
  );
});

test('restoreLayout keeps imagesPerSheet and rejects invalid values', () => {
  assert.equal(restoreLayout({ imagesPerSheet: 4 }).imagesPerSheet, 4);
  assert.equal(restoreLayout({ imagesPerSheet: 2 }).imagesPerSheet, 2);
  assert.equal(restoreLayout({ imagesPerSheet: 3 }).imagesPerSheet, 1);
  assert.equal(restoreLayout({ imagesPerSheet: '4' }).imagesPerSheet, 1);
});

test('restoreOptionValues keeps saved choices the printer still offers', () => {
  const saved = { Duplex: 'DuplexNoTumble', ColorModel: 'CMYK', Gone: 'x' };
  assert.deepEqual(restoreOptionValues([DUPLEX, COLOR], saved), {
    Duplex: 'DuplexNoTumble',
    ColorModel: 'RGB',
  });
  assert.deepEqual(restoreOptionValues([DUPLEX], undefined), { Duplex: 'None' });
});

test('restoreOptionValues uses the first choice when there is no default', () => {
  const option = { key: 'MediaType', label: 'Type', default: null, choices: ['Plain', 'Glossy'] };
  assert.deepEqual(restoreOptionValues([option], {}), { MediaType: 'Plain' });
});

function effectivePrinter(options, defaults, overrides) {
  const effective = mergeSettings(defaults, overrides);
  return { ...restoreLayout(effective), optionValues: restoreOptionValues(options, effective.optionValues) };
}

test('an old full per-printer localStorage entry is read as overrides and loses nothing', () => {
  const old = { orientation: 'landscape', marginMm: 5, fit: false, imagesPerSheet: 2, optionValues: { Duplex: 'DuplexNoTumble' } };
  const storage = fakeStorage({ 'webapp.settings': JSON.stringify({ lastPrinter: 'Office', merge: false, printers: { Office: old } }) });
  const { printers } = readSettings(storage);
  const defaults = { orientation: 'portrait', marginMm: 20, optionValues: { Duplex: 'None', ColorModel: 'Gray' } };
  assert.deepEqual(effectivePrinter([DUPLEX, COLOR], defaults, printers.Office), {
    orientation: 'landscape', marginMm: 5, fit: false, imagesPerSheet: 2,
    optionValues: { Duplex: 'DuplexNoTumble', ColorModel: 'Gray' },
  });
});

test('print effective settings: override, else default, else the printer default', () => {
  const defaults = { orientation: 'landscape', optionValues: { Duplex: 'DuplexNoTumble' } };
  const effective = effectivePrinter([DUPLEX, COLOR], defaults, { orientation: 'portrait' });
  assert.equal(effective.orientation, 'portrait');
  assert.equal(effective.marginMm, 0);
  assert.deepEqual(effective.optionValues, { Duplex: 'DuplexNoTumble', ColorModel: 'RGB' });
});

test('a default option choice the printer does not offer shows the fallback and stays stored', () => {
  const defaults = { optionValues: { Duplex: 'DuplexTumble' } };
  assert.equal(effectivePrinter([DUPLEX], defaults, {}).optionValues.Duplex, 'None');
  assert.deepEqual(defaults, { optionValues: { Duplex: 'DuplexTumble' } });
});

test('a changed option stores only that choice; save as default clears the printer overrides', () => {
  const printers = withOverride({ Office: { fit: false } }, 'Office', { optionValues: { Duplex: 'DuplexNoTumble' } });
  assert.deepEqual(printers, { Office: { fit: false, optionValues: { Duplex: 'DuplexNoTumble' } } });
  assert.deepEqual(withoutOverride(printers, 'Office'), {});
});
