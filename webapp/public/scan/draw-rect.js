// Drag to draw a rectangle on an element, with mouse, pen or touch.
// Callbacks get rects in fractions (0–1) of the element (see geometry.js).

import {
  rectFromPoints, hitTestRect, moveRect, resizeRect,
} from './geometry.js';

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

// How far from an edge or corner (px) a pointer still grabs it.
const EDGE_REACH_PX = 12;
// Two taps this close in time (ms) and place (fraction) count as a double tap.
const DOUBLE_TAP_MS = 400;
const DOUBLE_TAP_DISTANCE = 0.03;

const CURSORS = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  move: 'move',
};

// Like bindRectDrawing, but an existing selection can be moved (drag inside it) and
// resized (drag an edge or corner). getRect() gives that selection, or null for none.
// A drag that starts anywhere else draws a new one. A double tap outside the selection
// calls onDoubleTapOutside(). onDraw, onDone and onCancel work as in bindRectDrawing.
export function bindRectEditing(element, {
  getRect, onDraw, onDone, onCancel, onDoubleTapOutside, isEnabled = () => true,
}) {
  let drag = null;
  let lastTap = null;

  function hitAt(point) {
    const rect = getRect();
    if (!rect) {
      return null;
    }
    const box = element.getBoundingClientRect();
    const reach = { x: EDGE_REACH_PX / box.width, y: EDGE_REACH_PX / box.height };
    return hitTestRect(rect, point, reach);
  }

  function draggedRect(point) {
    if (drag.handle === 'move') {
      return moveRect(drag.original, point.x - drag.start.x, point.y - drag.start.y);
    }
    if (drag.handle) {
      return resizeRect(drag.original, drag.handle, point);
    }
    return rectFromPoints(drag.start, point);
  }

  // A tap that draws nothing: the second one of a pair resets.
  function registerTap(point) {
    const now = Date.now();
    const isDouble = lastTap
      && now - lastTap.time <= DOUBLE_TAP_MS
      && Math.hypot(point.x - lastTap.point.x, point.y - lastTap.point.y) <= DOUBLE_TAP_DISTANCE;
    if (isDouble) {
      lastTap = null;
      onDoubleTapOutside();
    } else {
      lastTap = { time: now, point };
    }
  }

  element.addEventListener('pointerdown', (event) => {
    if (!isEnabled() || event.button !== 0) {
      return;
    }
    event.preventDefault();
    element.setPointerCapture(event.pointerId);
    const start = pointerFraction(element, event);
    drag = {
      handle: hitAt(start), original: getRect(), start, rect: null,
    };
  });

  element.addEventListener('pointermove', (event) => {
    const point = pointerFraction(element, event);
    if (!drag) {
      element.style.cursor = isEnabled() ? (CURSORS[hitAt(point)] ?? '') : '';
      return;
    }
    drag.rect = draggedRect(point);
    onDraw(drag.rect);
  });

  element.addEventListener('pointerup', () => {
    if (!drag) {
      return;
    }
    const { handle, rect, start } = drag;
    drag = null;
    const isNewRect = !handle;
    const tooSmall = isNewRect && rect && (rect.width < MIN_SIZE || rect.height < MIN_SIZE);
    if (rect && !tooSmall) {
      onDone(rect);
      return;
    }
    onCancel();
    if (isNewRect) {
      registerTap(start);
    }
  });

  element.addEventListener('pointercancel', () => {
    if (!drag) {
      return;
    }
    drag = null;
    onCancel();
  });
}

// Positions an overlay element on rect (fractions) of its parent.
export function placeRect(overlay, rect) {
  overlay.style.left = `${rect.x * 100}%`;
  overlay.style.top = `${rect.y * 100}%`;
  overlay.style.width = `${rect.width * 100}%`;
  overlay.style.height = `${rect.height * 100}%`;
}
