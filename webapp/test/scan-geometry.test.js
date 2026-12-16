import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  orientedRectToRaw, rawRectToOriented, mmRectToFractions, fractionsToMmRect, composeCrop, rectFromPoints,
} from '../public/scan/geometry.js';

function assertRectClose(actual, expected) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-9, `${key}: ${actual[key]} != ${expected[key]}`);
  }
}

const RECT = { x: 0.1, y: 0.2, width: 0.3, height: 0.5 };

test('orientedRectToRaw and rawRectToOriented round-trip for every rotation and flip', () => {
  for (const rotate of [0, 90, 180, 270]) {
    for (const flipH of [false, true]) {
      for (const flipV of [false, true]) {
        const orientation = { rotate, flipH, flipV };
        assertRectClose(rawRectToOriented(orientedRectToRaw(RECT, orientation), orientation), RECT);
        assertRectClose(orientedRectToRaw(rawRectToOriented(RECT, orientation), orientation), RECT);
      }
    }
  }
});

test('no rotation and no flip keeps the rect', () => {
  assertRectClose(orientedRectToRaw(RECT, { rotate: 0, flipH: false, flipV: false }), RECT);
});

// rotate is clockwise: the raw left edge becomes the oriented top edge.
test('rotate 90 maps the oriented top-left quarter to the raw bottom-left quarter', () => {
  const topLeft = { x: 0, y: 0, width: 0.5, height: 0.5 };
  const raw = orientedRectToRaw(topLeft, { rotate: 90, flipH: false, flipV: false });
  assertRectClose(raw, { x: 0, y: 0.5, width: 0.5, height: 0.5 });
});

test('rotate 90 keeps a non-square rect as its transposed size', () => {
  const raw = orientedRectToRaw({ x: 0, y: 0, width: 0.25, height: 0.5 }, { rotate: 90, flipH: false, flipV: false });
  assertRectClose(raw, { x: 0, y: 0.75, width: 0.5, height: 0.25 });
});

test('flips are undone after the rotation is applied', () => {
  // rotate 90, then flipH: the oriented top-left quarter is the rotated top-right one,
  // which comes from the raw top-left quarter.
  const topLeft = { x: 0, y: 0, width: 0.5, height: 0.5 };
  assertRectClose(orientedRectToRaw(topLeft, { rotate: 90, flipH: true, flipV: false }), topLeft);
  assertRectClose(
    orientedRectToRaw(topLeft, { rotate: 0, flipH: false, flipV: true }),
    { x: 0, y: 0.5, width: 0.5, height: 0.5 },
  );
});

test('mm and fractions round-trip', () => {
  const bed = { width: 215.9, height: 297 };
  const area = { x: 10, y: 20.5, width: 100.3, height: 150 };
  const fractions = mmRectToFractions(area, bed);
  assertRectClose(fractions, { x: 10 / 215.9, y: 20.5 / 297, width: 100.3 / 215.9, height: 150 / 297 });
  assert.deepEqual(fractionsToMmRect(fractions, bed), area);
});

test('composeCrop places a selection inside the existing crop box', () => {
  const selection = { x: 0.5, y: 0, width: 0.5, height: 0.5 };
  assertRectClose(composeCrop(null, selection), selection);
  assertRectClose(
    composeCrop({ x: 0.2, y: 0.4, width: 0.4, height: 0.6 }, selection),
    { x: 0.4, y: 0.4, width: 0.2, height: 0.3 },
  );
});

test('rectFromPoints orders the corners and clamps them to the image', () => {
  assertRectClose(rectFromPoints({ x: 0.8, y: 0.6 }, { x: 0.2, y: 0.1 }), { x: 0.2, y: 0.1, width: 0.6, height: 0.5 });
  assertRectClose(rectFromPoints({ x: -0.5, y: 0.5 }, { x: 0.5, y: 1.5 }), { x: 0, y: 0.5, width: 0.5, height: 0.5 });
});
