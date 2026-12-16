// Pages column: thumbnails of the shared scan batch and the editor for the
// selected page. Every edit PATCHes the page's full edits object; the server
// renders the result, so the images are simply reloaded.

import { t } from '../i18n.js';
import * as api from '../api.js';
import { confirmAction } from '../confirm.js';
import { orientedRectToRaw, composeCrop } from './geometry.js';
import { bindRectDrawing, placeRect } from './draw-rect.js';

const $ = (id) => document.getElementById(id);

// Same as DEFAULT_EDITS in src/scan/render.js.
const DEFAULT_EDITS = {
  rotate: 0,
  flipH: false,
  flipV: false,
  crop: null,
  brightness: 0,
  contrast: 0,
  filters: [],
};

// The order filters are applied in, whatever order they were switched on.
const FILTERS = ['auto-level', 'auto-contrast', 'more-contrast', 'threshold', 'blur'];

let deps = { showError: () => {}, onPagesChange: () => {} };
let pages = []; // batch order, as GET /api/scan/batch returns them
let selectedId = null;
// Edit requests run one after another (saveQueue). While any is pending the
// buttons are locked; the sliders stay usable so keyboard focus is kept.
let pendingSaves = 0;
let saveQueue = Promise.resolve();
let reloadAfterSaves = false;
let batchRequest = 0; // only the newest GET /api/scan/batch response is used
let loadsInFlight = 0;
let pendingSelectId = null; // page to select once a batch load is applied
let cropMode = false;
let cropSelection = null; // fractions of the displayed page

function selectedIndex() {
  return pages.findIndex((page) => page.id === selectedId);
}

function selectedPage() {
  return pages[selectedIndex()] ?? null;
}

function isSaving() {
  return pendingSaves > 0;
}

// Changes whenever the edits change, so the browser fetches the new rendering.
function editsVersion(edits) {
  const text = JSON.stringify(edits);
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function pageImageUrl(page, size) {
  return api.scanPageImageUrl(page.id, size, editsVersion(page.edits));
}

// ---------- rendering: thumbnails ----------

function thumbElement(page, index) {
  const link = document.createElement('a');
  link.href = '#';
  link.className = 'scan-thumb';
  link.classList.toggle('selected', page.id === selectedId);
  link.dataset.id = page.id;
  link.setAttribute('aria-label', t('scan.pages.page', { n: index + 1 }));

  const image = document.createElement('img');
  image.src = pageImageUrl(page, 'thumb');
  image.alt = '';
  image.loading = 'lazy';

  const number = document.createElement('span');
  number.textContent = String(index + 1);

  link.append(image, number);
  return link;
}

function renderThumbs() {
  $('scan-pages-empty').hidden = pages.length > 0;
  $('scan-pages-hint').hidden = pages.length === 0;
  $('scan-discard').hidden = pages.length === 0;
  $('scan-thumbs').replaceChildren(...pages.map(thumbElement));
  deps.onPagesChange(pages.length);
}

// ---------- rendering: editor ----------

// The fill of a −100..100 slider runs from the middle to the value.
function renderSlider(input) {
  $(`${input.id}-value`).textContent = input.value;
  const percent = (Number(input.value) + 100) / 2;
  input.parentElement.style.setProperty('--_start', `${Math.min(50, percent)}%`);
  input.parentElement.style.setProperty('--_end', `${100 - Math.max(50, percent)}%`);
}

function setSlider(id, value) {
  $(id).value = String(value);
  renderSlider($(id));
}

function renderCrop(page) {
  $('scan-crop-bar').hidden = !cropMode;
  $('scan-crop-layer').hidden = !cropMode;
  $('scan-crop-rect').hidden = cropSelection === null;
  if (cropSelection) {
    placeRect($('scan-crop-rect'), cropSelection);
  }
  $('scan-crop-apply').disabled = isSaving() || cropSelection === null;
  $('scan-editor').querySelector('[data-edit="crop"]').classList.toggle('fill', cropMode);
  $('scan-reset-crop').hidden = page.edits.crop === null;
}

function renderEditor() {
  const page = selectedPage();
  $('scan-editor').hidden = page === null;
  if (page === null) {
    cropMode = false;
    cropSelection = null;
    return;
  }
  const { edits } = page;
  const index = selectedIndex();

  for (const button of $('scan-editor').querySelectorAll('button')) {
    button.disabled = isSaving();
  }
  $('scan-editor-image').src = pageImageUrl(page, 'full');
  // While saves are pending or a slider is being moved, the sliders show what the user set,
  // not the older server state.
  if (!isSaving() && !isSliderActive()) {
    setSlider('scan-brightness', edits.brightness);
    setSlider('scan-contrast', edits.contrast);
  }
  for (const chip of $('scan-filters').querySelectorAll('[data-filter]')) {
    const active = edits.filters.includes(chip.dataset.filter);
    chip.classList.toggle('fill', active);
    chip.setAttribute('aria-pressed', String(active));
  }
  $('scan-editor').querySelector('[data-edit="move-left"]').disabled = isSaving() || index === 0;
  $('scan-editor').querySelector('[data-edit="move-right"]').disabled = isSaving() || index === pages.length - 1;
  renderCrop(page);
}

function render() {
  renderThumbs();
  renderEditor();
}

// ---------- batch ----------

// Reloads the batch (another device may have changed it) and optionally selects a page.
export async function loadBatch(selectId = null) {
  if (selectId !== null) {
    pendingSelectId = selectId;
  }
  batchRequest += 1;
  const request = batchRequest;
  loadsInFlight += 1;
  let loaded;
  try {
    loaded = await api.scanBatch();
  } catch (err) {
    deps.showError(err);
    return;
  } finally {
    loadsInFlight -= 1;
  }
  // Outdated by a newer load or by an edit queued meanwhile; the later one reloads.
  if (request !== batchRequest) {
    return;
  }
  // An edit is pending: its answer is newer than this list, so load again once edits are done.
  if (isSaving()) {
    reloadAfterSaves = true;
    return;
  }
  pages = loaded;
  if (pendingSelectId !== null) {
    selectedId = pendingSelectId;
    pendingSelectId = null;
  }
  if (selectedPage() === null) {
    selectedId = null;
  }
  render();
}

function selectPage(id) {
  if (id === selectedId) {
    return;
  }
  selectedId = id;
  cropMode = false;
  cropSelection = null;
  render();
}

async function discardBatch() {
  const confirmed = await confirmAction({
    title: t('scan.pages.discardTitle'),
    text: t('scan.pages.discardText'),
    confirmLabel: t('scan.pages.discard'),
  });
  if (!confirmed) {
    return;
  }
  try {
    await api.clearScanBatch();
  } catch (err) {
    deps.showError(err);
  }
  await loadBatch();
}

// ---------- page actions ----------

// Queues one request after the pending ones. The batch is reloaded once the
// queue is empty when a request failed (the page may have changed elsewhere)
// or a batch load was outdated by these edits.
async function queueSave(work) {
  pendingSaves += 1;
  // A load already on its way may predate this edit: ignore it, reload afterwards.
  batchRequest += 1;
  if (loadsInFlight > 0) {
    reloadAfterSaves = true;
  }
  renderEditor();
  const run = saveQueue.then(work);
  saveQueue = run.catch(() => {});
  try {
    await run;
  } catch (err) {
    deps.showError(err);
    reloadAfterSaves = true;
  } finally {
    pendingSaves -= 1;
  }
  if (pendingSaves === 0 && reloadAfterSaves) {
    reloadAfterSaves = false;
    await loadBatch();
  } else {
    render();
  }
}

// Applied on top of the page's edits as they are when the request runs,
// so queued slider changes build on each other.
function saveEdits(changes) {
  const pageId = selectedId;
  return queueSave(async () => {
    const page = pages.find((p) => p.id === pageId);
    if (!page) {
      return;
    }
    const updated = await api.patchScanPage(pageId, { ...page.edits, ...changes });
    pages = pages.map((p) => (p.id === updated.id ? updated : p));
  });
}

function rotateBy(degrees) {
  const { rotate } = selectedPage().edits;
  return saveEdits({ rotate: (rotate + degrees) % 360 });
}

function toggleFilter(filter) {
  const active = new Set(selectedPage().edits.filters);
  if (active.has(filter)) {
    active.delete(filter);
  } else {
    active.add(filter);
  }
  return saveEdits({ filters: FILTERS.filter((name) => active.has(name)) });
}

function movePage(step) {
  const index = selectedIndex();
  const ids = pages.map((page) => page.id);
  [ids[index], ids[index + step]] = [ids[index + step], ids[index]];
  return queueSave(async () => {
    pages = await api.reorderScanPages(ids);
  });
}

async function deletePage() {
  const confirmed = await confirmAction({
    title: t('scan.edit.deleteTitle'),
    text: t('scan.edit.deleteText'),
    confirmLabel: t('scan.edit.deleteConfirm'),
  });
  if (!confirmed) {
    return;
  }
  // Select the page that takes this one's place, else the one before it.
  const pageId = selectedId;
  const index = selectedIndex();
  const neighbour = pages[index + 1] ?? pages[index - 1] ?? null;
  await queueSave(async () => {
    await api.deleteScanPage(pageId);
    pages = pages.filter((p) => p.id !== pageId);
    selectedId = neighbour?.id ?? null;
  });
}

// ---------- crop ----------

function toggleCropMode() {
  cropMode = !cropMode;
  cropSelection = null;
  renderEditor();
}

// The selection is drawn on the displayed page: oriented and already cropped.
// Undo the orientation, then place it inside the current crop box.
function applyCrop() {
  const { edits } = selectedPage();
  const selectionRaw = orientedRectToRaw(cropSelection, edits);
  cropMode = false;
  cropSelection = null;
  return saveEdits({ crop: composeCrop(edits.crop, selectionRaw) });
}

function bindCropDrawing() {
  bindRectDrawing($('scan-crop-layer'), {
    isEnabled: () => cropMode && !isSaving(),
    onDraw: (rect) => {
      $('scan-crop-rect').hidden = false;
      placeRect($('scan-crop-rect'), rect);
    },
    onDone: (rect) => {
      cropSelection = rect;
      renderEditor();
    },
    onCancel: () => renderEditor(),
  });
}

// ---------- events ----------

const EDIT_ACTIONS = {
  'rotate-left': () => rotateBy(270),
  'rotate-right': () => rotateBy(90),
  'rotate-180': () => rotateBy(180),
  'flip-h': () => saveEdits({ flipH: !selectedPage().edits.flipH }),
  'flip-v': () => saveEdits({ flipV: !selectedPage().edits.flipV }),
  crop: toggleCropMode,
  'crop-apply': applyCrop,
  'crop-cancel': toggleCropMode,
  'reset-crop': () => saveEdits({ crop: null }),
  'move-left': () => movePage(-1),
  'move-right': () => movePage(1),
  delete: deletePage,
  reset: () => saveEdits(structuredClone(DEFAULT_EDITS)),
};

// While a slider moves, the edit is saved once it rests for this long (ms), so fast
// sliding does not send a request per step.
const SLIDER_REST_MS = 250;
const sliderTimers = {};
const sliderSent = {};
let slidersMoving = 0;

function isSliderActive() {
  return slidersMoving > 0 || Object.keys(sliderTimers).length > 0;
}

function bindSlider(id, key) {
  const input = $(id);
  let moving = false;

  input.addEventListener('input', () => {
    renderSlider(input);
    if (!moving) {
      moving = true;
      slidersMoving += 1;
    }
    clearTimeout(sliderTimers[key]);
    sliderTimers[key] = setTimeout(() => {
      delete sliderTimers[key];
      sliderSent[key] = Number(input.value);
      saveEdits({ [key]: sliderSent[key] });
    }, SLIDER_REST_MS);
  });

  // Release: save the final value unless the rest timer already did.
  input.addEventListener('change', () => {
    if (moving) {
      moving = false;
      slidersMoving -= 1;
    }
    clearTimeout(sliderTimers[key]);
    delete sliderTimers[key];
    const value = Number(input.value);
    if (sliderSent[key] !== value) {
      sliderSent[key] = value;
      saveEdits({ [key]: value });
    }
  });
}

function bindEditor() {
  $('scan-editor').addEventListener('click', (event) => {
    const button = event.target.closest('[data-edit]');
    if (button) {
      EDIT_ACTIONS[button.dataset.edit]();
      return;
    }
    const chip = event.target.closest('[data-filter]');
    if (chip) {
      toggleFilter(chip.dataset.filter);
    }
  });

  // Sliders follow the finger at once; the image updates whenever they rest.
  bindSlider('scan-brightness', 'brightness');
  bindSlider('scan-contrast', 'contrast');

  bindCropDrawing();
}

// ---------- public ----------

export function initPages({ showError, onPagesChange }) {
  deps = { showError, onPagesChange };
  $('scan-thumbs').addEventListener('click', (event) => {
    const thumb = event.target.closest('[data-id]');
    if (thumb) {
      event.preventDefault();
      selectPage(thumb.dataset.id);
    }
  });
  $('scan-discard').addEventListener('click', discardBatch);
  bindEditor();
}

// Re-renders text not covered by data-i18n after a language switch.
export function refreshPagesLanguage() {
  renderThumbs();
}
