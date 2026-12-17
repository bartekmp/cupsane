import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readScanSettings, writeScanSettings, restoreScanSettings, pickDevice, presetArea,
  customArea, scanRequestSettings, saveFormats, defaultScanName,
} from '../public/scan/scan-settings.js';

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
  };
}

const OPTIONS = {
  sources: ['Flatbed', 'ADF'],
  modes: ['Color', 'Gray', 'Lineart'],
  resolutions: [100, 150, 300, 600],
  maxWidthMm: 215.9,
  maxHeightMm: 297,
  brightness: null,
  contrast: null,
  defaults: { source: 'Flatbed', mode: 'Color', resolution: 300 },
};

const FULL_BED = { preset: 'full', x: 0, y: 0, width: 215.9, height: 297 };

test('readScanSettings returns empty settings when nothing or garbage is stored', () => {
  const empty = { lastDevice: '', devices: {} };
  assert.deepEqual(readScanSettings(fakeStorage()), empty);
  assert.deepEqual(readScanSettings(fakeStorage({ 'webapp.scanSettings': '{oops' })), empty);
  assert.deepEqual(readScanSettings(fakeStorage({ 'webapp.scanSettings': '[1]' })), empty);
});

test('writeScanSettings keeps each device separately and remembers the last one', () => {
  const storage = fakeStorage();
  const settings = {
    lastDevice: 'net:host:b',
    devices: {
      'net:host:a': { mode: 'Gray', resolution: 150 },
      'net:host:b': { mode: 'Color', resolution: 600 },
    },
  };
  writeScanSettings(storage, settings);
  const read = readScanSettings(storage);
  assert.deepEqual(read, settings);
  assert.equal(restoreScanSettings(OPTIONS, read.devices['net:host:a']).mode, 'Gray');
  assert.equal(restoreScanSettings(OPTIONS, read.devices['net:host:b']).resolution, 600);
});

test('pickDevice prefers the last device, then the first one', () => {
  const devices = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
  assert.equal(pickDevice(devices, 'b'), 'b');
  assert.equal(pickDevice(devices, 'gone'), 'a');
  assert.equal(pickDevice([], 'a'), '');
});

test('restoreScanSettings restores valid saved values', () => {
  const saved = {
    source: 'ADF',
    mode: 'Gray',
    resolution: 600,
    area: { preset: 'a4' },
    format: 'jpeg',
    quality: 'low',
  };
  assert.deepEqual(restoreScanSettings(OPTIONS, saved), {
    source: 'ADF',
    mode: 'Gray',
    resolution: 600,
    area: { preset: 'a4', x: 0, y: 0, width: 210, height: 297 },
    format: 'jpeg',
    quality: 'low',
  });
});

test('restoreScanSettings falls back to device defaults on invalid values', () => {
  const saved = {
    source: 'Film', mode: 'Infrared', resolution: 1200, area: { preset: 'poster' }, format: 'gif', quality: 'x',
  };
  assert.deepEqual(restoreScanSettings(OPTIONS, saved), {
    source: 'Flatbed',
    mode: 'Color',
    resolution: 300,
    area: FULL_BED,
    format: 'pdf',
    quality: 'high',
  });
  assert.deepEqual(restoreScanSettings(OPTIONS, undefined), restoreScanSettings(OPTIONS, saved));
});

test('restoreScanSettings uses null source when the device has no source option', () => {
  const options = { ...OPTIONS, sources: null, defaults: { ...OPTIONS.defaults, source: null } };
  assert.equal(restoreScanSettings(options, { source: 'ADF' }).source, null);
});

test('restoreScanSettings keeps quality only when the format offers it', () => {
  assert.equal(restoreScanSettings(OPTIONS, { format: 'tiff', quality: 'lzw' }).quality, 'lzw');
  assert.equal(restoreScanSettings(OPTIONS, { format: 'tiff', quality: 'high' }).quality, 'none');
  assert.equal(restoreScanSettings(OPTIONS, { format: 'png', quality: 'high' }).quality, null);
});

test('area preset letter is 215.9 x 279.4 mm', () => {
  assert.deepEqual(presetArea('letter', OPTIONS), { preset: 'letter', x: 0, y: 0, width: 215.9, height: 279.4 });
});

test('area presets are clamped to a smaller bed', () => {
  const small = { ...OPTIONS, maxWidthMm: 200, maxHeightMm: 280 };
  assert.deepEqual(presetArea('a4', small), { preset: 'a4', x: 0, y: 0, width: 200, height: 280 });
  assert.deepEqual(presetArea('full', small), { preset: 'full', x: 0, y: 0, width: 200, height: 280 });
});

test('custom area larger than the bed is clamped', () => {
  const saved = { area: { preset: 'custom', x: 10, y: 20, width: 500, height: 500 } };
  assert.deepEqual(restoreScanSettings(OPTIONS, saved).area, {
    preset: 'custom', x: 10, y: 20, width: 205.9, height: 277,
  });
});

test('custom area with bad numbers or outside the bed falls back to the full bed', () => {
  const bad = [
    { preset: 'custom', x: 'a', y: 0, width: 10, height: 10 },
    { preset: 'custom', x: -5, y: 0, width: 10, height: 10 },
    { preset: 'custom', x: 300, y: 0, width: 10, height: 10 },
    { preset: 'custom', x: 0, y: 0, width: 0, height: 10 },
  ];
  for (const area of bad) {
    assert.deepEqual(restoreScanSettings(OPTIONS, { area }).area, FULL_BED);
  }
});

test('restoreScanSettings ignores a device default the device does not offer', () => {
  const options = { ...OPTIONS, defaults: { source: 'Film', mode: 'Infrared', resolution: 1200 } };
  const restored = restoreScanSettings(options, undefined);
  assert.equal(restored.source, 'Flatbed');
  assert.equal(restored.mode, 'Color');
  assert.equal(restored.resolution, 100);
});

test('customArea clamps a drawn or typed area to the bed and rejects bad ones', () => {
  assert.deepEqual(
    customArea({ x: 10, y: 20, width: 500, height: 500 }, OPTIONS),
    { preset: 'custom', x: 10, y: 20, width: 205.9, height: 277 },
  );
  assert.equal(customArea({ x: Number.NaN, y: 0, width: 10, height: 10 }, OPTIONS), null);
  assert.equal(customArea({ x: 0, y: 0, width: 0, height: 10 }, OPTIONS), null);
  assert.equal(customArea({ x: 216, y: 0, width: 10, height: 10 }, OPTIONS), null);
});

test('scanRequestSettings sends only what the scanner needs', () => {
  const settings = {
    source: 'ADF', mode: 'Gray', resolution: 300, format: 'pdf', quality: 'high',
    area: { preset: 'a4', x: 0, y: 0, width: 210, height: 297 },
  };
  assert.deepEqual(scanRequestSettings(settings), {
    source: 'ADF', mode: 'Gray', resolution: 300, area: { x: 0, y: 0, width: 210, height: 297 },
  });
  assert.equal('source' in scanRequestSettings({ ...settings, source: null }), false);
});

test('saveFormats offers the OCR formats only when OCR is available', () => {
  assert.deepEqual(saveFormats(false), ['pdf', 'jpeg', 'png', 'tiff']);
  assert.deepEqual(saveFormats(true), ['pdf', 'jpeg', 'png', 'tiff', 'pdf-ocr', 'txt']);
});

test('defaultScanName uses local time with zero padding', () => {
  assert.equal(defaultScanName(new Date(2026, 0, 5, 7, 3)), 'scan-2026-01-05_07-03');
  assert.equal(defaultScanName(new Date(2026, 11, 31, 23, 59)), 'scan-2026-12-31_23-59');
});

test('restoreScanSettings leaves the saved entry alone and applies it once offered again', () => {
  const saved = { mode: 'Color', resolution: 300 };
  const reduced = { ...OPTIONS, resolutions: [75, 150], defaults: { ...OPTIONS.defaults, resolution: 75 } };
  assert.equal(restoreScanSettings(reduced, saved).resolution, 75);
  assert.deepEqual(saved, { mode: 'Color', resolution: 300 });
  assert.equal(restoreScanSettings(OPTIONS, saved).resolution, 300);
});
