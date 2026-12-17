// Scan module: the Scan view (Settings | Preview | Pages) and the Scans view.
// Scanners are only queried once the Scan view is first shown.

import { t, has, getLang } from '../i18n.js';
import * as api from '../api.js';
import {
  emptyPreferences, rememberSettings, restoreScanSettings, pickDevice, presetArea,
} from './scan-settings.js';
import { initPreview, renderPreview, clearPreview } from './scan-preview.js';
import { initPages, loadBatch, refreshPagesLanguage } from './scan-pages.js';
import { initSave, setSavePageCount, renderSave } from './scan-save.js';
import { initScansLibrary, showScansLibrary, refreshScansLanguage } from './scans-library.js';

const $ = (id) => document.getElementById(id);

let deps = {
  config: null, showSnackbar: () => {}, showError: () => {}, showScans: () => {},
};
let devicesLoaded = false;

const state = {
  devices: [], // [{ id, label }]
  device: '',
  options: null, // scanner options of the selected device (see /api/scan/options)
  settings: null, // { source, mode, resolution, area, format, quality }
};

// Settings kept on the server (see scan-settings.js); `saved` is the working copy.
const SAVE_DELAY_MS = 300;
let saved = emptyPreferences();
let saveTimer = null;

// The preferences are loaded once, before the first scanner list; failing is not an error.
let preferencesLoaded = Promise.resolve();

function loadPreferences() {
  preferencesLoaded = api.getScanPreferences()
    .then((preferences) => { saved = preferences; })
    .catch((err) => console.warn('Cannot load scan preferences', err));
}

// Updates the copy now and sends it once the user stops changing things (last write wins).
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api.putScanPreferences(saved).catch((err) => console.warn('Cannot save scan preferences', err));
  }, SAVE_DELAY_MS);
}

// `changes` are the settings the user just changed, e.g. remember({ mode }).
function remember(changes) {
  if (!state.device || !state.settings) {
    return;
  }
  saved = rememberSettings(saved, state.device, changes);
  scheduleSave();
}

// Only the choice of scanner; its settings are saved when the user changes one.
function rememberDevice() {
  saved = { ...saved, lastDevice: state.device };
  scheduleSave();
}

// ---------- rendering ----------

// An <option>; known values get a translation key so a language switch relabels them.
function optionElement(value, i18nKey, rawLabel) {
  const option = document.createElement('option');
  option.value = String(value);
  if (i18nKey && has(i18nKey)) {
    option.dataset.i18n = i18nKey;
    option.textContent = t(i18nKey);
  } else {
    option.textContent = rawLabel;
  }
  return option;
}

function fillSelect(select, options, selected) {
  select.replaceChildren(...options);
  select.value = String(selected);
}

// key: 'unreachable' or 'noDevices'; null hides the message.
function showUnavailable(key) {
  const text = $('scan-unavailable-text');
  $('scan-unavailable').hidden = key === null;
  if (key !== null) {
    text.dataset.i18n = `scan.${key}`;
    text.textContent = t(`scan.${key}`);
  }
}

function renderDevices() {
  const options = state.devices.map((device) => optionElement(device.id, null, device.label));
  fillSelect($('scan-device'), options, state.device);
  $('scan-device').disabled = state.devices.length === 0;
}

// mm with the UI language's decimal separator (215,9 in Polish).
function formatMm(value) {
  return value.toLocaleString(getLang(), { maximumFractionDigits: 1 });
}

function renderAreaSize() {
  if (!state.settings) {
    return;
  }
  const { width, height } = state.settings.area;
  $('scan-area-size').textContent = `${formatMm(width)} × ${formatMm(height)} mm`;
}

function renderSettings() {
  const { options, settings } = state;
  $('scan-option-fields').hidden = false;

  $('scan-source-field').hidden = options.sources === null;
  if (options.sources !== null) {
    const sources = options.sources.map((source) => optionElement(source, `scan.source.${source}`, source));
    fillSelect($('scan-source'), sources, settings.source);
  }

  const modes = options.modes.map((mode) => optionElement(mode, `scan.mode.${mode}`, mode));
  fillSelect($('scan-mode'), modes, settings.mode);

  const resolutions = options.resolutions.map((dpi) => optionElement(dpi, null, `${dpi} dpi`));
  fillSelect($('scan-resolution'), resolutions, settings.resolution);

  $('scan-area').value = settings.area.preset;
  renderAreaSize();
}

function clearSettings() {
  state.options = null;
  state.settings = null;
  $('scan-option-fields').hidden = true;
  clearPreview();
}

// ---------- loading ----------

function setLoading(loading) {
  $('scan-settings-progress').hidden = !loading;
  $('scan-refresh').disabled = loading;
}

// Any failure leaves no usable scanner, so say so inline; unexpected errors also get a snackbar.
function handleLoadError(err) {
  showUnavailable('unreachable');
  if (err.code !== 'scanner_unreachable') {
    deps.showError(err);
  }
}

async function loadOptions() {
  clearSettings();
  if (!state.device) {
    return;
  }
  const device = state.device;
  const options = await api.scanOptions(device);
  // The user may have picked another scanner while this one answered.
  if (device !== state.device) {
    return;
  }
  state.options = options;
  state.settings = restoreScanSettings(options, saved.devices[device]);
  renderSettings();
  renderPreview();
  renderSave();
  // Not remembered: a value the scanner does not offer right now must stay saved.
}

async function loadDevices({ refresh = false } = {}) {
  setLoading(true);
  await preferencesLoaded;
  showUnavailable(null);
  try {
    state.devices = await api.scanDevices({ refresh });
    state.device = pickDevice(state.devices, saved.lastDevice);
    renderDevices();
    if (state.devices.length === 0) {
      clearSettings();
      showUnavailable('noDevices');
      return;
    }
    await loadOptions();
  } catch (err) {
    state.devices = [];
    state.device = '';
    renderDevices();
    clearSettings();
    handleLoadError(err);
  } finally {
    setLoading(false);
  }
}

async function selectDevice(device) {
  state.device = device;
  setLoading(true);
  showUnavailable(null);
  try {
    await loadOptions();
  } catch (err) {
    // A late failure for a scanner the user already switched away from is irrelevant.
    if (device === state.device) {
      handleLoadError(err);
    }
  } finally {
    if (device === state.device) {
      setLoading(false);
    }
  }
}

// ---------- events ----------

function selectArea(preset) {
  if (preset === 'custom') {
    state.settings.area = { ...state.settings.area, preset: 'custom' };
  } else {
    state.settings.area = presetArea(preset, state.options);
  }
  renderAreaSize();
  renderPreview();
}

// The area was drawn on the bed or typed in mm (scan-preview.js).
function onAreaChange() {
  $('scan-area').value = state.settings.area.preset;
  renderAreaSize();
  remember({ area: state.settings.area });
}

function bindSettings() {
  $('scan-device').addEventListener('change', (event) => {
    selectDevice(event.target.value);
    rememberDevice();
  });
  $('scan-refresh').addEventListener('click', () => loadDevices({ refresh: true }));

  $('scan-source').addEventListener('change', (event) => {
    state.settings.source = event.target.value;
    remember({ source: state.settings.source });
    renderPreview();
  });
  $('scan-mode').addEventListener('change', (event) => {
    state.settings.mode = event.target.value;
    remember({ mode: state.settings.mode });
    renderPreview();
  });
  $('scan-resolution').addEventListener('change', (event) => {
    state.settings.resolution = Number(event.target.value);
    remember({ resolution: state.settings.resolution });
  });
  $('scan-area').addEventListener('change', (event) => {
    selectArea(event.target.value);
    remember({ area: state.settings.area });
  });
}

// The saved pages left the batch, so show where they went.
function onScanSaved({ keepBatch }) {
  if (!keepBatch) {
    loadBatch();
    deps.showScans();
  }
}

// A scan that finished after a reload, or on another device, shows up when
// the user comes back to the tab without switching views.
function reloadBatchOnReturn() {
  if (document.visibilityState === 'visible' && !$('scan-view').hidden) {
    loadBatch();
  }
}

// ---------- public ----------

// showScans: switch to the Scans view. openPrintQueue: switch to the print
// module's file list and reload it (only called when the print module is on).
export function initScan({
  config, showSnackbar, showError, showScans, openPrintQueue,
}) {
  deps = {
    config, showSnackbar, showError, showScans,
  };
  loadPreferences();
  bindSettings();
  document.addEventListener('visibilitychange', reloadBatchOnReturn);
  window.addEventListener('focus', reloadBatchOnReturn);
  initPreview({
    state,
    onAreaChange,
    onPageScanned: (page) => loadBatch(page.id),
    showSnackbar,
    showError,
  });
  initPages({ showError, onPagesChange: setSavePageCount });
  initSave({
    config,
    state,
    remember,
    showSnackbar,
    showError,
    onSaved: onScanSaved,
  });
  initScansLibrary({
    config, showSnackbar, showError, openPrintQueue,
  });
}

// Re-renders text not covered by data-i18n after a language switch.
export function refreshScanLanguage() {
  renderAreaSize();
  renderPreview();
  refreshPagesLanguage();
  refreshScansLanguage();
}

export function showScanView() {
  $('scan-view').hidden = false;
  if (!devicesLoaded) {
    devicesLoaded = true;
    loadDevices();
  }
  // Another device may have scanned or edited pages meanwhile.
  loadBatch();
}

export function hideScanView() {
  $('scan-view').hidden = true;
}

export function showScansView() {
  $('scans-view').hidden = false;
  showScansLibrary();
}

export function hideScansView() {
  $('scans-view').hidden = true;
}
