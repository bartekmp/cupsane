// Modal preview of a saved scan: PDF pages (pdf.js), an image or text, with page
// and zoom controls. Opened from the Scans library.

import { t } from '../i18n.js';
import { renderPdf } from '../preview.js';
import * as api from '../api.js';

const $ = (id) => document.getElementById(id);

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;

let deps = { showError: () => {} };
// Bumped on every open and close, so a slow load of an earlier scan is dropped.
let openCount = 0;
let zoom = 1;
// Quarter turns clockwise, view only: the saved file is not changed.
let turns = 0;

function pageFigures() {
  return [...$('scan-viewer-body').querySelectorAll('figure')];
}

// The page whose top is the last one above the top third of the visible area.
function currentPageIndex() {
  const body = $('scan-viewer-body').getBoundingClientRect();
  const limit = body.top + body.height / 3;
  let index = 0;
  pageFigures().forEach((figure, i) => {
    if (figure.getBoundingClientRect().top <= limit) {
      index = i;
    }
  });
  return index;
}

function renderPageNav() {
  const total = pageFigures().length;
  const index = currentPageIndex();
  $('scan-viewer-page').textContent = `${index + 1} / ${total}`;
  $('scan-viewer-prev').disabled = index === 0;
  $('scan-viewer-next').disabled = index >= total - 1;
}

function goToPage(index) {
  const figures = pageFigures();
  const target = figures[Math.min(figures.length - 1, Math.max(0, index))];
  target.scrollIntoView({ block: 'start' });
}

function setZoom(value) {
  zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
  $('scan-viewer-body').style.setProperty('--zoom', String(zoom));
  $('scan-viewer-zoom').textContent = `${Math.round(zoom * 100)}%`;
  $('scan-viewer-zoom-out').disabled = zoom <= MIN_ZOOM;
  $('scan-viewer-zoom-in').disabled = zoom >= MAX_ZOOM;
}

// A page turned a quarter swaps its width and height; --ratio (width / height of the
// page itself) lets the CSS make room for that.
function applyRotation() {
  const body = $('scan-viewer-body');
  body.style.setProperty('--rot', `${turns * 90}deg`);
  body.toggleAttribute('data-turned', turns % 2 === 1);
  for (const figure of pageFigures()) {
    const media = figure.querySelector('canvas, img');
    const width = media.naturalWidth || media.width;
    const height = media.naturalHeight || media.height;
    if (width && height) {
      figure.style.setProperty('--ratio', String(width / height));
    }
  }
}

function rotate(direction) {
  turns = (turns + direction + 4) % 4;
  applyRotation();
  renderPageNav();
}

function showControls({ pages, zoomable }) {
  $('scan-viewer-pages-nav').hidden = !pages;
  $('scan-viewer-zoom-nav').hidden = !zoomable;
}

async function showPdf(response, token) {
  const data = new Uint8Array(await response.arrayBuffer());
  await renderPdf($('scan-viewer-body'), data, { isCurrent: () => token === openCount });
  if (token !== openCount) {
    return;
  }
  showControls({ pages: pageFigures().length > 1, zoomable: true });
  applyRotation();
  renderPageNav();
}

async function showImage(response, token) {
  const blob = await response.blob();
  if (token !== openCount) {
    return;
  }
  const image = document.createElement('img');
  image.alt = '';
  image.src = URL.createObjectURL(blob);
  const figure = document.createElement('figure');
  figure.append(image);
  $('scan-viewer-body').replaceChildren(figure);
  showControls({ pages: false, zoomable: true });
  // The size of the image is known once it has loaded.
  await image.decode().catch(() => {});
  if (token === openCount) {
    applyRotation();
  }
}

async function showText(response, token) {
  const text = await response.text();
  if (token !== openCount) {
    return;
  }
  const block = document.createElement('pre');
  block.textContent = text;
  $('scan-viewer-body').replaceChildren(block);
  showControls({ pages: false, zoomable: false });
}

function closeViewer() {
  openCount += 1;
  for (const image of $('scan-viewer-body').querySelectorAll('img')) {
    URL.revokeObjectURL(image.src);
  }
  $('scan-viewer-body').replaceChildren();
}

export async function openScanViewer(entry) {
  openCount += 1;
  const token = openCount;
  $('scan-viewer-title').textContent = `${entry.name}.${entry.ext}`;
  $('scan-viewer-body').replaceChildren();
  $('scan-viewer-body').scrollTo(0, 0);
  showControls({ pages: false, zoomable: false });
  setZoom(1);
  turns = 0;
  applyRotation();
  $('scan-viewer-progress').hidden = false;
  $('scan-viewer').showModal();

  try {
    const response = await fetch(api.scanViewUrl(entry.id));
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    if (entry.ext === 'pdf') {
      await showPdf(response, token);
    } else if (entry.ext === 'txt') {
      await showText(response, token);
    } else {
      await showImage(response, token);
    }
  } catch (err) {
    if (token === openCount) {
      $('scan-viewer').close();
      deps.showError(err);
    }
  } finally {
    if (token === openCount) {
      $('scan-viewer-progress').hidden = true;
    }
  }
}

export function initScanViewer({ showError }) {
  deps = { showError };
  const dialog = $('scan-viewer');
  dialog.addEventListener('close', closeViewer);
  // A click on the backdrop lands on the dialog element itself.
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      dialog.close();
    }
  });
  $('scan-viewer-close').addEventListener('click', () => dialog.close());
  $('scan-viewer-zoom-in').addEventListener('click', () => setZoom(zoom + ZOOM_STEP));
  $('scan-viewer-zoom-out').addEventListener('click', () => setZoom(zoom - ZOOM_STEP));
  $('scan-viewer-rotate-left').addEventListener('click', () => rotate(-1));
  $('scan-viewer-rotate-right').addEventListener('click', () => rotate(1));
  $('scan-viewer-zoom-fit').addEventListener('click', () => setZoom(1));
  $('scan-viewer-prev').addEventListener('click', () => goToPage(currentPageIndex() - 1));
  $('scan-viewer-next').addEventListener('click', () => goToPage(currentPageIndex() + 1));
  $('scan-viewer-body').addEventListener('scroll', () => {
    if (!$('scan-viewer-pages-nav').hidden) {
      renderPageNav();
    }
  });
  dialog.addEventListener('keydown', (event) => {
    if ($('scan-viewer-pages-nav').hidden) {
      return;
    }
    if (event.key === 'ArrowRight') {
      goToPage(currentPageIndex() + 1);
    } else if (event.key === 'ArrowLeft') {
      goToPage(currentPageIndex() - 1);
    }
  });
}
