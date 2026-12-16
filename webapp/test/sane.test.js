import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import {
  writeSaneConfig,
  parseDeviceList,
  parseOptions,
  createScanner,
  ScannerUnreachableError,
  ScannerBusyError,
  ScanSettingError,
} from '../src/scan/sane.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const hasScanimage = spawnSync('scanimage', ['--version']).status === 0;

const HPAIO_ID = 'hpaio:/usb/DeskJet_2700_series?serial=TH00000000';
const A4_COLOR = {
  mode: 'Color',
  resolution: 300,
  area: { x: 0, y: 0, width: 210, height: 290 },
};

function fixture(name) {
  return fs.readFile(path.join(FIXTURES, name), 'utf8');
}

function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'webapp-sane-'));
}

// Fake scanimage: `-f` lists `devices`, `-A` returns the hpaio fixture,
// a scan resolves after `delayMs`.
async function fakeRun({ delayMs = 0, devices = [HPAIO_ID] } = {}) {
  const options = await fixture('scanimage-hpaio-options.txt');
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === '-f') {
      return Buffer.from(devices.map((id) => `${id}\tHP Scanner\n`).join(''));
    }
    if (args[0] === '-A') {
      return Buffer.from(options);
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return Buffer.from('png');
  };
  return { run, calls };
}

test('parseDeviceList reads id and label', async () => {
  const devices = parseDeviceList(await fixture('scanimage-list.txt'));
  assert.deepEqual(devices[0], { id: 'test:0', label: 'Noname frontend-tester' });
  assert.equal(devices.length, 2);
});

test('parseOptions reads an hpaio-like device', async () => {
  const options = parseOptions(await fixture('scanimage-hpaio-options.txt'));
  assert.deepEqual(options.sources, ['Flatbed']);
  assert.deepEqual(options.modes, ['Lineart', 'Gray', 'Color']);
  assert.deepEqual(options.resolutions, [75, 100, 150, 200, 300, 600]);
  assert.ok(Math.abs(options.maxWidthMm - 215.9) < 0.01);
  assert.ok(Math.abs(options.maxHeightMm - 296.926) < 0.01);
  assert.deepEqual(options.brightness, { min: -1000, max: 1000 });
  assert.deepEqual(options.contrast, { min: -1000, max: 1000 });
  assert.deepEqual(options.defaults, { source: 'Flatbed', mode: 'Lineart', resolution: 75 });
});

test('parseOptions expands a resolution range from the test backend', async () => {
  const options = parseOptions(await fixture('scanimage-test-options.txt'));
  assert.deepEqual(options.sources, ['Flatbed', 'Automatic Document Feeder']);
  assert.deepEqual(options.modes, ['Gray', 'Color']);
  assert.deepEqual(options.resolutions, [75, 100, 150, 200, 300, 600]);
  assert.equal(options.maxWidthMm, 200);
  assert.equal(options.brightness, null);
  assert.equal(options.contrast, null);
});

test('writeSaneConfig writes dll.conf and net.conf', async () => {
  const dir = await tempDir();
  await writeSaneConfig(dir, { host: 'scanbox', port: 6566, connectTimeoutS: 3 });
  assert.equal(await fs.readFile(path.join(dir, 'dll.conf'), 'utf8'), 'net\n');
  assert.equal(await fs.readFile(path.join(dir, 'net.conf'), 'utf8'), 'connect_timeout = 3\nscanbox\n');
});

test('writeSaneConfig rejects a port the net backend cannot use', async () => {
  const dir = await tempDir();
  await assert.rejects(writeSaneConfig(dir, { host: 'scanbox', port: 7000 }));
});

test('scan builds scanimage args', async () => {
  const { run, calls } = await fakeRun();
  const scanner = createScanner({ configDir: '/unused', run });
  const result = await scanner.scan(HPAIO_ID, { ...A4_COLOR, brightness: 10 });
  assert.equal(result.dpi, 300);
  assert.ok(Buffer.isBuffer(result.png));
  const args = calls.at(-1).join(' ');
  assert.ok(args.includes(`-d ${HPAIO_ID}`), args);
  assert.ok(args.includes('--format=png --mode Color --resolution 300 -l 0 -t 0 -x 210 -y 290'), args);
  assert.ok(args.includes('--brightness 10'), args);
});

test('scan sets the source before mode and resolution', async () => {
  // hpaio falls back to its default resolution when the source is set after it.
  const { run, calls } = await fakeRun();
  const scanner = createScanner({ configDir: '/unused', run });
  await scanner.scan(HPAIO_ID, { ...A4_COLOR, source: 'Flatbed' });
  const args = calls.at(-1);
  assert.ok(args.indexOf('--source') < args.indexOf('--mode'), args.join(' '));
  assert.ok(args.indexOf('--source') < args.indexOf('--resolution'), args.join(' '));
});

test('A4 height slightly over the bed is clamped to the bed', async () => {
  const { run, calls } = await fakeRun();
  const scanner = createScanner({ configDir: '/unused', run });
  await scanner.scan(HPAIO_ID, { ...A4_COLOR, area: { x: 0, y: 0, width: 210, height: 297 } });
  const args = calls.at(-1).join(' ');
  assert.ok(args.includes('-x 210 -y 296.876'), args);
});

test('preview forces 100 dpi and the full bed', async () => {
  const { run, calls } = await fakeRun();
  const scanner = createScanner({ configDir: '/unused', run });
  const result = await scanner.preview(HPAIO_ID, { ...A4_COLOR, area: { x: 10, y: 10, width: 20, height: 20 } });
  assert.equal(result.dpi, 100);
  const args = calls.at(-1).join(' ');
  assert.ok(args.includes('--resolution 100 -l 0 -t 0 -x 215.85 -y 296.876'), args);
});

test('a concurrent scan is rejected as busy', async () => {
  const { run } = await fakeRun({ delayMs: 50 });
  const scanner = createScanner({ configDir: '/unused', run });
  const first = scanner.scan(HPAIO_ID, A4_COLOR);
  assert.equal(scanner.isBusy(), true);
  await assert.rejects(scanner.scan(HPAIO_ID, A4_COLOR), ScannerBusyError);
  await assert.rejects(scanner.preview(HPAIO_ID, A4_COLOR), ScannerBusyError);
  await first;
  assert.equal(scanner.isBusy(), false);
  await scanner.scan(HPAIO_ID, A4_COLOR);
});

test('invalid settings are rejected', async () => {
  const { run } = await fakeRun();
  const scanner = createScanner({ configDir: '/unused', run });
  const invalid = [
    { ...A4_COLOR, mode: 'Sepia' },
    { ...A4_COLOR, resolution: 1200 },
    { ...A4_COLOR, area: { x: 10, y: 0, width: 210, height: 297 } },
    { ...A4_COLOR, area: { x: 0, y: 0, width: 210, height: 300 } },
    { ...A4_COLOR, area: { x: 216, y: 0, width: 0.5, height: 10 } },
    { ...A4_COLOR, area: { x: 0, y: 297, width: 10, height: 0.5 } },
    { ...A4_COLOR, area: { x: 0, y: 0, width: 0, height: 10 } },
    { ...A4_COLOR, source: 'ADF' },
    { ...A4_COLOR, brightness: 5000 },
  ];
  for (const settings of invalid) {
    await assert.rejects(scanner.scan(HPAIO_ID, settings), ScanSettingError, JSON.stringify(settings));
  }
  assert.equal(scanner.isBusy(), false);
});

test('device list is cached until refresh', async () => {
  const list = await fixture('scanimage-list.txt');
  let calls = 0;
  const run = async () => {
    calls += 1;
    return Buffer.from(list);
  };
  const scanner = createScanner({ configDir: '/unused', run });
  await scanner.listDevices();
  await scanner.listDevices();
  assert.equal(calls, 1);
  const devices = await scanner.listDevices({ refresh: true });
  assert.equal(calls, 2);
  assert.equal(devices[0].id, 'test:0');
});

test('an empty device list is not cached', async () => {
  const list = await fixture('scanimage-list.txt');
  const outputs = ['', list];
  let calls = 0;
  const run = async () => {
    calls += 1;
    return Buffer.from(outputs.shift() ?? list);
  };
  const scanner = createScanner({ configDir: '/unused', run });
  assert.deepEqual(await scanner.listDevices(), []);
  const devices = await scanner.listDevices();
  assert.equal(devices[0].id, 'test:0');
  await scanner.listDevices();
  assert.equal(calls, 2);
});

test('an unlisted device is rejected without querying it', async () => {
  const { run, calls } = await fakeRun();
  const scanner = createScanner({ configDir: '/unused', run });
  const unknown = 'net:evil.example:test:0';
  await assert.rejects(scanner.getOptions(unknown), ScanSettingError);
  await assert.rejects(scanner.scan(unknown, A4_COLOR), ScanSettingError);
  await assert.rejects(scanner.preview(unknown, A4_COLOR), ScanSettingError);
  assert.ok(calls.every((args) => !args.includes(unknown)), JSON.stringify(calls));
  assert.equal(scanner.isBusy(), false);
});

test('a device missing from the cached list is found by listing again', async () => {
  const devices = [];
  const { run } = await fakeRun({ devices });
  const scanner = createScanner({ configDir: '/unused', run });
  devices.push('test:0');
  await scanner.listDevices();
  devices.push(HPAIO_ID);
  const options = await scanner.getOptions(HPAIO_ID);
  assert.ok(options.modes.length > 0);
});

test('no scanner at all is reported as unreachable', async () => {
  const { run } = await fakeRun({ devices: [] });
  const scanner = createScanner({ configDir: '/unused', run });
  await assert.rejects(scanner.getOptions(HPAIO_ID), ScannerUnreachableError);
});

test('unreachable saned fails fast', { skip: !hasScanimage, timeout: 10_000 }, async () => {
  // Nothing listens on 127.0.0.1:6566 in the test image.
  const dir = await tempDir();
  await writeSaneConfig(dir, { host: '127.0.0.1', port: 6566, connectTimeoutS: 2 });
  const scanner = createScanner({ configDir: dir });
  try {
    assert.deepEqual(await scanner.listDevices(), []);
  } catch (err) {
    assert.ok(err instanceof ScannerUnreachableError, err.message);
  }
  await assert.rejects(scanner.getOptions('net:127.0.0.1:test:0'), ScannerUnreachableError);
});

test('scans a PNG with the SANE test backend', { skip: !hasScanimage }, async () => {
  const dir = await tempDir();
  await writeSaneConfig(dir, { backend: 'test' });
  const scanner = createScanner({ configDir: dir });
  const devices = await scanner.listDevices();
  assert.ok(devices.some((d) => d.id === 'test:0'));
  const { png, dpi } = await scanner.scan('test:0', {
    mode: 'Color',
    resolution: 100,
    area: { x: 0, y: 0, width: 50, height: 30 },
  });
  assert.equal(dpi, 100);
  const meta = await sharp(png).metadata();
  assert.equal(meta.format, 'png');
  const expectedWidth = (50 / 25.4) * 100;
  assert.ok(Math.abs(meta.width - expectedWidth) <= 2, `width ${meta.width}`);
});
