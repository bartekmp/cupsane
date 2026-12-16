// Drag to draw a rectangle on an element, with mouse, pen or touch.
// Callbacks get rects in fractions (0–1) of the element (see geometry.js).

import { rectFromPoints } from './geometry.js';

// Drags smaller than this (fraction of the element) count as a stray tap.
const MIN_SIZE = 0.02;

function pointerFraction(element, event) {
  const box = element.getBoundingClientRect();
  return {
    x: (event.clientX - box.left) / box.width,
    y: (event.clientY - box.top) / box.height,
  };
}

// onDraw(rect) runs while dragging, onDone(rect) once on release. A tap or a
// cancelled drag calls onCancel() instead, so the caller can redraw what it had.
// isEnabled() lets the caller switch drawing off without unbinding.
export function bindRectDrawing(element, {
  onDraw, onDone, onCancel, isEnabled = () => true,
}) {
  let start = null;
  let rect = null;

  element.addEventListener('pointerdown', (event) => {
    if (!isEnabled() || event.button !== 0) {
      return;
    }
    event.preventDefault();
    element.setPointerCapture(event.pointerId);
    start = pointerFraction(element, event);
    rect = null;
  });

  element.addEventListener('pointermove', (event) => {
    if (!start) {
      return;
    }
    rect = rectFromPoints(start, pointerFraction(element, event));
    onDraw(rect);
  });

  function finish(drawn) {
    if (drawn && drawn.width >= MIN_SIZE && drawn.height >= MIN_SIZE) {
      onDone(drawn);
    } else {
      onCancel();
    }
  }

  element.addEventListener('pointerup', () => {
    if (!start) {
      return;
    }
    const drawn = rect;
    start = null;
    rect = null;
    finish(drawn);
  });

  element.addEventListener('pointercancel', () => {
    if (!start) {
      return;
    }
    start = null;
    rect = null;
    finish(null);
  });
}

// Positions an overlay element on rect (fractions) of its parent.
export function placeRect(overlay, rect) {
  overlay.style.left = `${rect.x * 100}%`;
  overlay.style.top = `${rect.y * 100}%`;
  overlay.style.width = `${rect.width * 100}%`;
  overlay.style.height = `${rect.height * 100}%`;
}
