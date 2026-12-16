// Preview column: Preview and Scan buttons, the scanner bed with the scan area
// drawn on it, and the area in mm. Shares `state` with scan-app.js.

import { t } from '../i18n.js';
import * as api from '../api.js';
import { mmRectToFractions, fractionsToMmRect } from './geometry.js';
import { bindRectDrawing, placeRect } from './draw-rect.js';
import { customArea, scanRequestSettings } from './scan-settings.js';

const $ = (id) => document.getElementById(id);

const AREA_INPUTS = { x: 'scan-area-x', y: 'scan-area-y', width: 'scan-area-width', height: 'scan-area-height' };

let deps = {
  state: null, onAreaChange: () => {}, onPageScanned: () => {}, showSnackbar: () => {}, showError: () => {},
};
let busy = false;
let bedImageUrl = null;

function bedMm() {
  return { width: deps.state.options.maxWidthMm, height: deps.state.options.maxHeightMm };
}

function isReady() {
  return deps.state.options !== null && deps.state.settings !== null;
}

// ---------- rendering ----------

function renderButtons() {
  const disabled = busy || !isReady();
  $('scan-preview-button').disabled = disabled;
  $('scan-button').disabled = disabled;
  $('scan-progress').hidden = !busy;
}

function renderArea() {
  const area = deps.state.settings.area;
  placeRect($('scan-area-rect'), mmRectToFractions(area, bedMm()));
  $('scan-area-rect').hidden = false;
  for (const [key, id] of Object.entries(AREA_INPUTS)) {
    $(id).value = String(area[key]);
  }
}

function clearBedImage() {
  if (bedImageUrl) {
    URL.revokeObjectURL(bedImageUrl);
    bedImageUrl = null;
  }
  $('scan-bed-image').removeAttribute('src');
  $('scan-bed-image').hidden = true;
}

// ---------- actions ----------

function setArea(area) {
  deps.state.settings.area = area;
  renderArea();
  deps.onAreaChange();
}

function readAreaInputs() {
  const area = {};
  for (const [key, id] of Object.entries(AREA_INPUTS)) {
    area[key] = $(id).valueAsNumber;
  }
  return area;
}

function onAreaInput() {
  const area = customArea(readAreaInputs(), deps.state.options);
  if (area) {
    setArea(area);
  } else {
    renderArea(); // put the last valid values back
  }
}

async function runScanner(work) {
  busy = true;
  renderButtons();
  try {
    await work();
  } catch (err) {
    deps.showError(err);
  } finally {
    busy = false;
    renderButtons();
  }
}

function preview() {
  const { device, settings } = deps.state;
  return runScanner(async () => {
    const blob = await api.scanPreview(device, scanRequestSettings(settings));
    // The user may have picked another scanner meanwhile; that bed must stay empty.
    if (device !== deps.state.device) {
      return;
    }
    clearBedImage();
    bedImageUrl = URL.createObjectURL(blob);
    $('scan-bed-image').src = bedImageUrl;
    $('scan-bed-image').hidden = false;
  });
}

function scan() {
  const { device, settings } = deps.state;
  return runScanner(async () => {
    const page = await api.scanPage(device, scanRequestSettings(settings));
    deps.showSnackbar(t('scan.scanned'));
    await deps.onPageScanned(page);
  });
}

function bindBedDrawing() {
  bindRectDrawing($('scan-bed'), {
    isEnabled: isReady,
    onDraw: (rect) => placeRect($('scan-area-rect'), rect),
    onDone: (rect) => {
      const area = customArea(fractionsToMmRect(rect, bedMm()), deps.state.options);
      if (area) {
        setArea(area);
      } else {
        renderArea();
      }
    },
    onCancel: () => renderArea(),
  });
}

// ---------- public ----------

export function initPreview({
  state, onAreaChange, onPageScanned, showSnackbar, showError,
}) {
  deps = {
    state, onAreaChange, onPageScanned, showSnackbar, showError,
  };
  $('scan-preview-button').addEventListener('click', preview);
  $('scan-button').addEventListener('click', scan);
  for (const id of Object.values(AREA_INPUTS)) {
    $(id).addEventListener('change', onAreaInput);
  }
  bindBedDrawing();
  renderPreview();
}

// Called when the scanner, its options or the area preset change.
export function renderPreview() {
  renderButtons();
  const ready = isReady();
  $('scan-bed').hidden = !ready;
  $('scan-area-hint').hidden = !ready;
  $('scan-area-fields').hidden = !ready;
  if (!ready) {
    return;
  }
  const bed = bedMm();
  $('scan-bed').style.aspectRatio = `${bed.width} / ${bed.height}`;
  renderArea();
}

// A preview of one scanner says nothing about another one.
export function clearPreview() {
  clearBedImage();
  renderPreview();
}
