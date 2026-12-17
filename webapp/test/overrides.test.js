import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSettings, withOverride, withoutOverride, hasOverride,
} from '../public/overrides.js';
import { restoreScanSettings } from '../public/scan/scan-settings.js';

const OPTIONS = {
  sources: ['Flatbed'],
  modes: ['Color', 'Gray'],
  resolutions: [75, 150, 300],
  maxWidthMm: 215.9,
  maxHeightMm: 297,
  defaults: { source: 'Flatbed', mode: 'Color', resolution: 75 },
};

function effective(options, defaults, overrides) {
  return restoreScanSettings(options, mergeSettings(defaults, overrides));
}

test('effective value is override, else default, else the scanner default', () => {
  const defaults = { mode: 'Gray', resolution: 300 };
  assert.deepEqual(
    [effective(OPTIONS, defaults, { resolution: 150 }).mode, effective(OPTIONS, defaults, { resolution: 150 }).resolution],
    ['Gray', 150],
  );
  assert.equal(effective(OPTIONS, {}, {}).resolution, 75);
  assert.equal(effective(OPTIONS, undefined, undefined).mode, 'Color');
  assert.equal(effective(OPTIONS, { resolution: 300 }, {}).resolution, 300);
});

test('a value the scanner does not offer shows the fallback but is not deleted', () => {
  const defaults = { resolution: 300 };
  const reduced = { ...OPTIONS, resolutions: [75, 150] };
  assert.equal(effective(reduced, defaults, {}).resolution, 75);
  assert.deepEqual(defaults, { resolution: 300 });
  assert.equal(effective(OPTIONS, defaults, {}).resolution, 300);
});

test('withOverride stores only the changed keys and does not mutate its input', () => {
  const before = { a: { mode: 'Gray' } };
  const after = withOverride(before, 'a', { resolution: 150 });
  assert.deepEqual(after, { a: { mode: 'Gray', resolution: 150 } });
  assert.deepEqual(withOverride({}, 'b', { mode: 'Color' }), { b: { mode: 'Color' } });
  assert.deepEqual(before, { a: { mode: 'Gray' } });
});

test('optionValues are merged per choice', () => {
  const merged = mergeSettings(
    { orientation: 'auto', optionValues: { Duplex: 'None', PageSize: 'A4' } },
    { optionValues: { Duplex: 'DuplexNoTumble' } },
  );
  assert.deepEqual(merged, { orientation: 'auto', optionValues: { Duplex: 'DuplexNoTumble', PageSize: 'A4' } });
  assert.deepEqual(withOverride({ p: { optionValues: { A: '1' } } }, 'p', { optionValues: { B: '2' } }),
    { p: { optionValues: { A: '1', B: '2' } } });
});

test('withoutOverride clears one device (save as default, reset) and hasOverride reports it', () => {
  const overrides = { a: { mode: 'Gray' }, b: { resolution: 150 } };
  assert.equal(hasOverride(overrides, 'a'), true);
  assert.equal(hasOverride(overrides, 'c'), false);
  assert.equal(hasOverride({ a: {} }, 'a'), false);
  const cleared = withoutOverride(overrides, 'a');
  assert.deepEqual(cleared, { b: { resolution: 150 } });
  assert.deepEqual(overrides.a, { mode: 'Gray' });
});
