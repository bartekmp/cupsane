// Pure geometry for the scan UI. Rects are { x, y, width, height } in
// fractions (0–1) of an image. The page shown to the user is "oriented":
// raw → rotate (clockwise degrees) → flipV / flipH, the same order the server
// renders in (src/scan/render.js).

// A raw point after the clockwise rotation, in fractions of the rotated image.
function rotatePoint({ x, y }, rotate) {
  switch (rotate) {
    case 90:
      return { x: 1 - y, y: x };
    case 180:
      return { x: 1 - x, y: 1 - y };
    case 270:
      return { x: y, y: 1 - x };
    default:
      return { x, y };
  }
}

// Undoes rotatePoint.
function unrotatePoint({ x, y }, rotate) {
  switch (rotate) {
    case 90:
      return { x: y, y: 1 - x };
    case 180:
      return { x: 1 - x, y: 1 - y };
    case 270:
      return { x: 1 - y, y: x };
    default:
      return { x, y };
  }
}

// Flipping is its own inverse.
function flipPoint({ x, y }, { flipH, flipV }) {
  return {
    x: flipH ? 1 - x : x,
    y: flipV ? 1 - y : y,
  };
}

// Maps both corners of a rect and rebuilds it, since a rotation or flip can swap them.
function mapRect(rect, mapPoint) {
  const a = mapPoint({ x: rect.x, y: rect.y });
  const b = mapPoint({ x: rect.x + rect.width, y: rect.y + rect.height });
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

// A rect drawn on the oriented page → the same region of the raw image.
export function orientedRectToRaw(rect, { rotate, flipH, flipV }) {
  return mapRect(rect, (point) => unrotatePoint(flipPoint(point, { flipH, flipV }), rotate));
}

// A rect of the raw image → where it appears on the oriented page.
export function rawRectToOriented(rect, { rotate, flipH, flipV }) {
  return mapRect(rect, (point) => flipPoint(rotatePoint(point, rotate), { flipH, flipV }));
}

export function mmRectToFractions(areaMm, bedMm) {
  return {
    x: areaMm.x / bedMm.width,
    y: areaMm.y / bedMm.height,
    width: areaMm.width / bedMm.width,
    height: areaMm.height / bedMm.height,
  };
}

// One decimal is plenty for mm and avoids float noise.
function roundMm(value) {
  return Math.round(value * 10) / 10;
}

export function fractionsToMmRect(rect, bedMm) {
  return {
    x: roundMm(rect.x * bedMm.width),
    y: roundMm(rect.y * bedMm.height),
    width: roundMm(rect.width * bedMm.width),
    height: roundMm(rect.height * bedMm.height),
  };
}

const FULL_IMAGE = { x: 0, y: 0, width: 1, height: 1 };

// The server crops the raw image first, so a selection on an already cropped page
// (in raw orientation, fractions of the current crop box) lands inside that box.
export function composeCrop(oldCrop, selectionRaw) {
  const box = oldCrop ?? FULL_IMAGE;
  return {
    x: box.x + selectionRaw.x * box.width,
    y: box.y + selectionRaw.y * box.height,
    width: selectionRaw.width * box.width,
    height: selectionRaw.height * box.height,
  };
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

// The rect spanned by two dragged points, kept inside the image.
export function rectFromPoints(a, b) {
  const left = clamp01(Math.min(a.x, b.x));
  const top = clamp01(Math.min(a.y, b.y));
  const right = clamp01(Math.max(a.x, b.x));
  const bottom = clamp01(Math.max(a.y, b.y));
  return { x: left, y: top, width: right - left, height: bottom - top };
}
