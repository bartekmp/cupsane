import { t, has, setLang, getLang, detectLang, applyTranslations } from './i18n.js';
import * as api from './api.js';
import { renderPdf } from './preview.js';
import { confirmAction } from './confirm.js';
import { uploadWithPassword, promptPassword } from './password.js';
import { initPrinterWizard, openPrinterWizard } from './printer-wizard.js';
import { viewForPath } from './route.js';
import { mergeSettings, withOverride, withoutOverride, hasOverride } from './overrides.js';
import { loadSupplies } from './supplies.js';
import { initHistory, showHistory, hideHistory } from './history.js';
import { initJobs, trackPrintedJobs, renderJobs } from './jobs.js';
import {
  initScan, showScanView, hideScanView, showScansView, hideScansView, refreshScanLanguage,
} from './scan/scan-app.js';
import { PAPER_SIZES, DEFAULT_PAPER, limitPageSizes } from './paper.js';
import {
  readSettings, writeSettings, pickPrinter, restoreLayout, restoreOptionValues,
} from './settings.js';

const COLOR_OPTION_KEYS = ['ColorModel', 'print-color-mode'];
const GRAYSCALE_PATTERN = /gray|mono|monochrome/i;
// Codes whose server message carries useful detail (e.g. CUPS stderr).
const DETAIL_CODES = ['cups_error', 'conversion_failed'];

const PREVIEW_DEBOUNCE_MS = 400;
const POLL_INTERVAL_MS = 10_000;
const SNACKBAR_MS = 6000;
const DEFAULT_IMAGE_WIDTH_MM = 100;

const state = {
  files: [],
  printers: [],
  printer: '',
  options: [], // [{ key, label, default, choices }] of the selected printer
  optionValues: {}, // option key -> chosen value
  merge: true,
  copies: 1,
  orientation: 'auto',
  marginMm: 0,
  fit: true,
  imagesPerSheet: 1,
  printing: false,
};

const $ = (id) => document.getElementById(id);

// Settings remembered in localStorage (see settings.js).
const saved = readSettings(localStorage);

function rememberGlobal() {
  saved.lastPrinter = state.printer;
  saved.merge = state.merge;
  writeSettings(localStorage, saved);
}

// Two tiers (see overrides.js): the server's defaults per printer, shared by everyone,
// and this browser's overrides (saved.printers), which hold only the fields the user changed.
let printDefaults = {}; // printer name -> settings

// A failed load is no blocking error: the printers just have no defaults.
async function loadPrintDefaults() {
  try {
    printDefaults = (await api.getPrintDefaults()).printers;
  } catch (err) {
    console.warn('Cannot load print defaults', err);
  }
}

// `changes` are the settings the user just changed, e.g. rememberPrinterSettings({ fit }).
// Never called after restoring settings, so a fallback is never saved.
function rememberPrinterSettings(changes) {
  if (!state.printer) {
    return;
  }
  saved.printers = withOverride(saved.printers, state.printer, changes);
  writeSettings(localStorage, saved);
  renderDefaultButtons();
}

function renderDefaultButtons() {
  $('print-defaults').hidden = !state.printer;
  $('print-reset').hidden = !hasOverride(saved.printers, state.printer);
}

// Shows the effective settings of the selected printer: override, else default, else its own default.
function applyEffectiveSettings() {
  const effective = mergeSettings(printDefaults[state.printer], saved.printers[state.printer]);
  state.optionValues = restoreOptionValues(state.options, effective.optionValues);
  applyLayout(restoreLayout(effective));
  renderOptions();
  renderDefaultButtons();
  jobChanged();
}

async function saveAsDefault() {
  const confirmed = await confirmAction({
    title: t('defaults.confirmTitle'),
    text: t('defaults.print.confirmText'),
    confirmLabel: t('defaults.confirm'),
  });
  if (!confirmed || !state.printer) {
    return;
  }
  const printer = state.printer;
  const settings = {
    orientation: state.orientation,
    marginMm: state.marginMm,
    fit: state.fit,
    imagesPerSheet: state.imagesPerSheet,
    optionValues: { ...state.optionValues },
  };
  try {
    await api.putPrintDefaults(printer, settings);
  } catch (err) {
    showError(err);
    return;
  }
  printDefaults[printer] = settings;
  saved.printers = withoutOverride(saved.printers, printer);
  writeSettings(localStorage, saved);
  renderDefaultButtons();
  showSnackbar(t('defaults.saved'));
}

function resetToDefaults() {
  saved.printers = withoutOverride(saved.printers, state.printer);
  writeSettings(localStorage, saved);
  applyEffectiveSettings();
}

function applyLayout({ orientation, marginMm, fit, imagesPerSheet }) {
  state.orientation = orientation;
  state.marginMm = marginMm;
  state.fit = fit;
  state.imagesPerSheet = imagesPerSheet;
  $('orientation').value = orientation;
  $('margins').value = marginMm;
  $('fit').checked = fit;
  $('images-per-sheet').value = imagesPerSheet;
  updateImagesPerSheetHelp();
}

// Without merge the server prints every image on its own sheet; say so.
function updateImagesPerSheetHelp() {
  $('images-per-sheet-help').hidden = state.merge || state.imagesPerSheet === 1;
}

// ---------- snackbar ----------

let snackbarTimer;

function showSnackbar(text, { error = false } = {}) {
  const bar = $('snackbar');
  $('snackbar-text').textContent = text;
  bar.classList.toggle('error', error);
  bar.classList.add('active');
  clearTimeout(snackbarTimer);
  snackbarTimer = setTimeout(hideSnackbar, SNACKBAR_MS);
}

function hideSnackbar() {
  $('snackbar').classList.remove('active');
}

function errorText(err) {
  const key = `error.${err.code}`;
  let text = has(key) ? t(key) : t('error.internal');
  if (DETAIL_CODES.includes(err.code) && err.message) {
    text += ` ${err.message}`;
  }
  return text;
}

function showError(err) {
  console.error(err);
  showSnackbar(errorText(err), { error: true });
}

// ---------- job ----------

function selectedPaper() {
  const pageSize = state.optionValues.PageSize;
  return PAPER_SIZES.includes(pageSize) ? pageSize : DEFAULT_PAPER;
}

function buildJob() {
  return {
    printer: state.printer || undefined,
    merge: state.merge,
    copies: state.copies,
    layout: {
      paper: selectedPaper(),
      orientation: state.orientation,
      marginMm: state.marginMm,
      fit: state.fit,
      imagesPerSheet: state.imagesPerSheet,
    },
    options: state.optionValues,
  };
}

function hasSelectedFiles() {
  return state.files.some((file) => file.selected);
}

function isGrayscale() {
  return COLOR_OPTION_KEYS.some((key) => GRAYSCALE_PATTERN.test(state.optionValues[key] ?? ''));
}

// Syncs the Print button and preview styling with the current state.
function refreshJobUi() {
  updatePrintButton();
  $('preview-pages').classList.toggle('grayscale', isGrayscale());
  // An invalid range is not saved, so the preview no longer matches the UI.
  $('preview-pages').classList.toggle('stale', hasInvalidRange());
}

// Called after anything that affects the print job.
function jobChanged() {
  refreshJobUi();
  schedulePreview();
}

// File PATCHes still in flight. Print and preview wait for them, so a range
// edited right before clicking Print is saved before the job is built.
const pendingPatches = new Set();

function trackPatch(promise) {
  pendingPatches.add(promise);
  promise.finally(() => pendingPatches.delete(promise));
}

function waitForPatches() {
  return Promise.allSettled([...pendingPatches]);
}

// ---------- files ----------

function replaceFile(updated) {
  state.files = state.files.map((file) => (file.id === updated.id ? updated : file));
}

function fileItem(file, index) {
  const fragment = $('file-item-template').content.cloneNode(true);
  applyTranslations(fragment);
  const item = fragment.querySelector('.file-item');
  const role = (name) => item.querySelector(`[data-role="${name}"]`);

  item.dataset.id = file.id;
  role('selected').checked = file.selected;
  role('name').textContent = file.name;
  role('pages').textContent = t('files.pages', { count: file.pageCount });
  role('range').value = file.pages;
  if (file.image) {
    role('range').closest('.field').hidden = true;
    role('image-controls').hidden = false;
    syncImageControls(item, file.image);
  }
  role('up').disabled = index === 0;
  role('down').disabled = index === state.files.length - 1;
  return item;
}

// Writes an image's placement settings into its file item; the width input
// is only shown for the 'width' placement.
function syncImageControls(item, image) {
  const role = (name) => item.querySelector(`[data-role="${name}"]`);
  role('placement').value = image.placement;
  role('position').value = image.position;
  role('width').value = image.widthMm ?? DEFAULT_IMAGE_WIDTH_MM;
  role('width-field').hidden = image.placement !== 'width';
}

function renderFiles() {
  const items = state.files.map((file, index) => fileItem(file, index));
  $('file-list').replaceChildren(...items);
  $('files-empty').hidden = state.files.length > 0;
  $('clear-files').hidden = state.files.length === 0;
}

function hasInvalidRange() {
  return $('file-list').querySelector('.field.invalid') !== null;
}

// True while the user is typing a page range or has an unsaved invalid one;
// polling must not re-render the list then, or their input would be lost.
function hasPendingEdits() {
  return document.activeElement?.matches('[data-role="range"], [data-role="width"]') || hasInvalidRange();
}

async function refreshFiles({ force = false } = {}) {
  let files;
  try {
    files = await api.listFiles();
  } catch (err) {
    if (force) {
      showError(err);
    }
    return;
  }
  if (!force && (hasPendingEdits() || JSON.stringify(files) === JSON.stringify(state.files))) {
    return;
  }
  state.files = files;
  renderFiles();
  jobChanged();
}

async function uploadFiles(fileList) {
  if (fileList.length === 0) {
    return;
  }
  $('upload-progress').hidden = false;
  $('upload-label').textContent = t('files.uploading');
  // One request per file, so one unsupported file does not block the others.
  for (const file of fileList) {
    try {
      await uploadWithPassword(
        (password) => api.uploadFile(file, password),
        (wasWrong) => promptPassword(file.name, wasWrong),
      );
    } catch (err) {
      showSnackbar(`${file.name}: ${errorText(err)}`, { error: true });
    }
  }
  $('upload-progress').hidden = true;
  $('upload-label').textContent = t('files.upload');
  await refreshFiles({ force: true });
}

async function toggleSelected(id, checkbox) {
  try {
    replaceFile(await api.patchFile(id, { selected: checkbox.checked }));
    jobChanged();
  } catch (err) {
    checkbox.checked = !checkbox.checked;
    showError(err);
  }
}

function setRangeError(field, message) {
  const output = field.querySelector('output');
  field.classList.toggle('invalid', message !== null);
  output.classList.toggle('invalid', message !== null);
  output.textContent = message ?? t('files.rangeHint');
}

async function updateRange(id, input) {
  const field = input.closest('.field');
  try {
    // Update state in place without re-rendering, so focus can move on freely.
    replaceFile(await api.patchFile(id, { pages: input.value.trim() }));
    setRangeError(field, null);
    jobChanged();
  } catch (err) {
    if (err.code === 'range_invalid') {
      setRangeError(field, t('error.range_invalid'));
      refreshJobUi();
    } else {
      showError(err);
    }
  }
}

// PATCH body for an image control change. Switching to 'width' also sends
// a width, so the server never gets 'width' placement without one.
function imageChanges(input, file) {
  const role = input.dataset.role;
  if (role === 'placement' && input.value === 'width') {
    return { placement: 'width', widthMm: file.image.widthMm ?? DEFAULT_IMAGE_WIDTH_MM };
  }
  if (role === 'width') {
    return { widthMm: readNumber(input, DEFAULT_IMAGE_WIDTH_MM) };
  }
  return { [role]: input.value };
}

async function updateImage(id, input) {
  const file = state.files.find((entry) => entry.id === id);
  if (!file) {
    return;
  }
  try {
    const updated = await api.patchFile(id, imageChanges(input, file));
    replaceFile(updated);
    // Look the item up again: a poll may have re-rendered the list meanwhile.
    const item = $('file-list').querySelector(`[data-id="${id}"]`);
    if (item) {
      syncImageControls(item, updated.image);
    }
    jobChanged();
  } catch (err) {
    showError(err);
    await refreshFiles({ force: true });
  }
}

async function moveFile(id, delta, buttonRole) {
  const ids = state.files.map((file) => file.id);
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= ids.length) {
    return;
  }
  [ids[from], ids[to]] = [ids[to], ids[from]];

  try {
    state.files = await api.reorderFiles(ids);
  } catch (err) {
    showError(err);
    await refreshFiles({ force: true });
    return;
  }
  renderFiles();
  jobChanged();
  // Keep focus on the moved file's button so it can be tapped again.
  $('file-list').querySelector(`[data-id="${id}"] [data-role="${buttonRole}"]`)?.focus();
}

async function deleteFile(id) {
  try {
    await api.deleteFile(id);
  } catch (err) {
    showError(err);
  }
  await refreshFiles({ force: true });
}

async function clearFiles() {
  const confirmed = await confirmAction({
    title: t('files.clearTitle'),
    text: t('files.clearText'),
    confirmLabel: t('files.clearConfirm'),
  });
  if (!confirmed) {
    return;
  }
  try {
    await api.clearFiles();
  } catch (err) {
    showError(err);
  }
  await refreshFiles({ force: true });
}

function onFileListClick(event) {
  const button = event.target.closest('button[data-role]');
  if (!button) {
    return;
  }
  const id = button.closest('.file-item').dataset.id;
  const role = button.dataset.role;
  if (role === 'up') {
    moveFile(id, -1, role);
  } else if (role === 'down') {
    moveFile(id, 1, role);
  } else if (role === 'delete') {
    deleteFile(id);
  }
}

const IMAGE_CONTROL_ROLES = ['placement', 'position', 'width'];

// `change` fires on blur (and Enter) for text/number inputs, and on toggle or pick
// for checkboxes and selects.
function onFileListChange(event) {
  const input = event.target;
  const id = input.closest('.file-item').dataset.id;
  const role = input.dataset.role;
  if (role === 'selected') {
    trackPatch(toggleSelected(id, input));
  } else if (role === 'range') {
    trackPatch(updateRange(id, input));
  } else if (IMAGE_CONTROL_ROLES.includes(role)) {
    trackPatch(updateImage(id, input));
  }
}

function bindDragAndDrop() {
  const panel = $('files-panel');
  // Stop the browser from opening files dropped outside the panel.
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  panel.addEventListener('dragover', (event) => {
    event.preventDefault();
    panel.classList.add('dragging');
  });
  panel.addEventListener('dragleave', (event) => {
    if (!panel.contains(event.relatedTarget)) {
      panel.classList.remove('dragging');
    }
  });
  panel.addEventListener('drop', (event) => {
    event.preventDefault();
    panel.classList.remove('dragging');
    uploadFiles([...event.dataTransfer.files]);
  });
}

// ---------- printers & settings ----------

function renderPrinters() {
  const select = $('printer');
  select.replaceChildren(...state.printers.map((printer) => new Option(printer.label ?? printer.name, printer.name)));
  select.value = state.printer;

  const none = state.printers.length === 0;
  $('printer-field').hidden = none;
  $('no-printers').hidden = !none;
  updatePrintButton();
}

function optionLabel(option) {
  const key = `option.${option.key}`;
  return has(key) ? t(key) : option.label;
}

function choiceLabel(optionKey, choice) {
  const key = `value.${optionKey}.${choice}`;
  return has(key) ? t(key) : choice;
}

function optionField(option) {
  const select = document.createElement('select');
  select.dataset.key = option.key;
  for (const choice of option.choices) {
    select.add(new Option(choiceLabel(option.key, choice), choice));
  }
  select.value = state.optionValues[option.key];

  const label = document.createElement('label');
  label.textContent = optionLabel(option);
  const icon = document.createElement('i');
  icon.textContent = 'arrow_drop_down';

  const field = document.createElement('div');
  field.className = 'field label suffix border';
  field.append(select, label, icon);
  return field;
}

function renderOptions() {
  $('printer-options').replaceChildren(...state.options.map(optionField));
}

async function loadOptions() {
  const printer = state.printer;
  loadSupplies(printer);
  let options = [];
  if (printer) {
    try {
      options = await api.getPrinterOptions(printer);
    } catch (err) {
      showError(err);
    }
  }
  if (printer !== state.printer) {
    return; // the user picked another printer meanwhile
  }
  // An option without choices has nothing to send (its default is null).
  state.options = limitPageSizes(options).filter((option) => option.choices.length > 0);
  applyEffectiveSettings();
}

async function loadPrinters(selectName) {
  if (selectName) {
    saved.lastPrinter = selectName;
  }
  try {
    state.printers = await api.listPrinters();
  } catch (err) {
    state.printers = [];
    showError(err);
  }
  state.printer = pickPrinter(state.printers, saved.lastPrinter);
  renderPrinters();
  await loadOptions();
}

function openRenameDialog() {
  const printer = state.printers.find((p) => p.name === state.printer);
  if (!printer) {
    return;
  }
  $('rename-input').value = printer.label ?? printer.name;
  $('rename-dialog').showModal();
  $('rename-input').select();
}

async function saveRename(label) {
  try {
    await api.renamePrinter(state.printer, label);
    state.printers = await api.listPrinters();
    renderPrinters();
    showSnackbar(t('rename.done'));
  } catch (err) {
    showError(err);
  }
}

function bindRename() {
  const dialog = $('rename-dialog');
  $('rename-button').addEventListener('click', openRenameDialog);
  $('rename-cancel').addEventListener('click', () => dialog.close());
  $('rename-form').addEventListener('submit', () => {
    saveRename($('rename-input').value);
  });
}

async function removeSelectedPrinter() {
  const printer = state.printers.find((p) => p.name === state.printer);
  if (!printer) {
    return;
  }
  const confirmed = await confirmAction({
    title: t('printer.remove.title'),
    text: t('printer.remove.text', { name: printer.label ?? printer.name }),
    confirmLabel: t('printer.remove.confirm'),
  });
  if (!confirmed) {
    return;
  }
  try {
    await api.removePrinter(printer.name);
    showSnackbar(t('printer.remove.done'));
    await loadPrinters();
  } catch (err) {
    showError(err);
  }
}

function bindPrinterManagement() {
  initPrinterWizard({
    errorText,
    onChange: async (selectName) => {
      await loadPrinters(selectName);
      showSnackbar(t('printer.add.done'));
    },
  });
  for (const button of document.querySelectorAll('[data-add-printer]')) {
    button.addEventListener('click', openPrinterWizard);
  }
  $('remove-button').addEventListener('click', removeSelectedPrinter);
}

// Reads a number input, clamps it into [min, max] and writes the clamped value back.
function readNumber(input, fallback) {
  const min = Number(input.min);
  const max = Number(input.max);
  let value = Math.round(Number(input.value));
  if (input.value.trim() === '' || Number.isNaN(value)) {
    value = fallback;
  }
  value = Math.min(max, Math.max(min, value));
  input.value = value;
  return value;
}

function bindSettings() {
  $('printer').addEventListener('change', (event) => {
    state.printer = event.target.value;
    rememberGlobal();
    loadOptions();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isModuleOn('print')) {
      loadSupplies(state.printer);
    }
  });
  $('print-save-default').addEventListener('click', saveAsDefault);
  $('print-reset').addEventListener('click', resetToDefaults);
  $('copies').addEventListener('change', (event) => {
    state.copies = readNumber(event.target, 1);
    jobChanged();
  });
  $('orientation').addEventListener('change', (event) => {
    state.orientation = event.target.value;
    rememberPrinterSettings({ orientation: state.orientation });
    jobChanged();
  });
  $('margins').addEventListener('change', (event) => {
    state.marginMm = readNumber(event.target, 0);
    rememberPrinterSettings({ marginMm: state.marginMm });
    jobChanged();
  });
  $('fit').addEventListener('change', (event) => {
    state.fit = event.target.checked;
    rememberPrinterSettings({ fit: state.fit });
    jobChanged();
  });
  $('images-per-sheet').addEventListener('change', (event) => {
    state.imagesPerSheet = Number(event.target.value);
    updateImagesPerSheetHelp();
    rememberPrinterSettings({ imagesPerSheet: state.imagesPerSheet });
    jobChanged();
  });
  $('merge').addEventListener('change', (event) => {
    state.merge = event.target.checked;
    updateImagesPerSheetHelp();
    rememberGlobal();
    jobChanged();
  });
  $('printer-options').addEventListener('change', (event) => {
    const { key } = event.target.dataset;
    state.optionValues[key] = event.target.value;
    rememberPrinterSettings({ optionValues: { [key]: event.target.value } });
    jobChanged();
  });
}

// ---------- preview ----------

let previewTimer;
let previewController = null;
let previewSeq = 0;

function showPreviewState(mode) {
  $('preview-empty').hidden = mode !== 'empty';
  $('preview-pages').hidden = mode === 'empty';
  $('preview-progress').hidden = mode !== 'loading';
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(refreshPreview, PREVIEW_DEBOUNCE_MS);
}

// Only the latest request may render: older ones are aborted, and any
// response or render step that finishes late is ignored via `isCurrent`.
async function refreshPreview() {
  const seq = ++previewSeq;
  const isCurrent = () => seq === previewSeq;
  previewController?.abort();
  previewController = new AbortController();

  await waitForPatches();
  if (!isCurrent()) {
    return;
  }
  if (!hasSelectedFiles()) {
    showPreviewState('empty');
    return;
  }
  showPreviewState('loading');
  try {
    const pdf = await api.previewPdf(buildJob(), previewController.signal);
    if (!isCurrent()) {
      return;
    }
    await renderPdf($('preview-pages'), pdf, { isCurrent });
    if (isCurrent()) {
      showPreviewState('ready');
    }
  } catch (err) {
    if (!isCurrent() || err.name === 'AbortError') {
      return;
    }
    if (err.code === 'nothing_selected') {
      showPreviewState('empty');
    } else {
      showPreviewState('ready');
      showError(err);
    }
  }
}

// ---------- print ----------

function updatePrintButton() {
  $('print-button').disabled = state.printing || !state.printer || !hasSelectedFiles() || hasInvalidRange();
}

async function print() {
  state.printing = true;
  updatePrintButton();
  $('print-label').textContent = t('print.sending');
  try {
    await waitForPatches();
    // A just-saved edit may have made the job invalid or empty.
    if (hasInvalidRange() || !hasSelectedFiles()) {
      return;
    }
    const { jobs, historyError } = await api.print(buildJob());
    trackPrintedJobs(jobs);
    if (historyError) {
      showSnackbar(t('print.historyError'), { error: true });
    }
  } catch (err) {
    showError(err);
  } finally {
    // Printed files leave the queue, also when a later job of the print failed.
    await refreshFiles({ force: true });
    state.printing = false;
    $('print-label').textContent = t('print.button');
    updatePrintButton();
  }
}

// ---------- shell: modules, views, tabs, language, theme ----------

// Module of each top-level view; /api/config says which modules are on.
const VIEW_MODULES = { print: 'print', history: 'print', scan: 'scan', scans: 'scan' };

let enabledModules = ['print'];
let currentView = 'print';

function isModuleOn(module) {
  return enabledModules.includes(module);
}

function highlightTab(tabBar, active) {
  for (const tab of tabBar.querySelectorAll('[data-tab]')) {
    tab.classList.toggle('active', tab.dataset.tab === active);
  }
}

// Phone: each module has its own tab bar; only the current module's one is shown.
function updateTabs() {
  const module = VIEW_MODULES[currentView];
  $('tabs').hidden = module !== 'print';
  $('scan-tabs').hidden = module !== 'scan';
  highlightTab($('tabs'), currentView === 'history' ? 'history' : $('layout').dataset.tab);
  highlightTab($('scan-tabs'), currentView === 'scans' ? 'scans' : $('scan-view').dataset.tab);
  for (const button of $('module-switch').querySelectorAll('[data-module]')) {
    button.classList.toggle('active', button.dataset.module === module);
  }
}

// 'print' shows the Files/Settings/Preview layout, 'history' the History view,
// 'scan' the Settings/Preview/Pages layout, 'scans' the Scans library.
function showView(view) {
  currentView = view;
  $('layout').hidden = view !== 'print';
  $('print-button').hidden = view !== 'print';
  for (const button of $('view-switch').querySelectorAll('[data-view]')) {
    button.classList.toggle('active', button.dataset.view === view);
  }
  if (isModuleOn('print')) {
    if (view === 'history') {
      showHistory();
    } else {
      hideHistory();
    }
  }
  if (isModuleOn('scan')) {
    if (view === 'scan') {
      showScanView();
    } else {
      hideScanView();
    }
    if (view === 'scans') {
      showScansView();
    } else {
      hideScansView();
    }
  }
  updateTabs();
  window.scrollTo(0, 0);
}

function showTab(name) {
  if (name === 'history') {
    showView('history');
    return;
  }
  $('layout').dataset.tab = name;
  showView('print');
}

function showScanTab(name) {
  if (name === 'scans') {
    showView('scans');
    return;
  }
  $('scan-view').dataset.tab = name;
  showView('scan');
}

// A scan was sent to print: show the file list (phone: Files tab) with it.
function openPrintQueue() {
  showTab('files');
  refreshFiles({ force: true });
}

function renderTitle() {
  $('app-title').textContent = t('app.title');
  document.title = t('app.title');
}

// Hides the views of disabled modules; the phone module switch needs both modules.
function applyModules() {
  renderTitle();
  $('app-icon').textContent = isModuleOn('print') ? 'print' : 'scanner';
  for (const button of $('view-switch').querySelectorAll('[data-view]')) {
    button.hidden = !isModuleOn(VIEW_MODULES[button.dataset.view]);
  }
  $('module-switch').hidden = !(isModuleOn('print') && isModuleOn('scan'));
}

async function loadConfig() {
  try {
    return await api.getConfig();
  } catch (err) {
    showError(err);
    return { modules: ['print'], ocr: false };
  }
}

function renderLangButton() {
  $('lang-label').textContent = getLang().toUpperCase();
}

async function toggleLang() {
  await setLang(getLang() === 'pl' ? 'en' : 'pl');
  renderLangButton();
  renderTitle();
  // Dynamic content is built with t(), so rebuild it in the new language.
  if (isModuleOn('print')) {
    renderFiles();
    renderOptions();
    renderJobs();
    if (currentView === 'history') {
      showHistory();
    }
  }
  if (isModuleOn('scan')) {
    refreshScanLanguage();
  }
}

function followSystemTheme() {
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    document.body.classList.toggle('dark', query.matches);
    document.body.classList.toggle('light', !query.matches);
  };
  apply();
  query.addEventListener('change', apply);
}

function bindEvents() {
  $('file-input').addEventListener('change', (event) => {
    uploadFiles([...event.target.files]);
    event.target.value = ''; // allow picking the same file again
  });
  $('file-list').addEventListener('click', onFileListClick);
  $('file-list').addEventListener('change', onFileListChange);
  $('clear-files').addEventListener('click', clearFiles);
  bindDragAndDrop();
  bindSettings();
  bindRename();
  bindPrinterManagement();

  $('tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) {
      event.preventDefault();
      showTab(tab.dataset.tab);
    }
  });
  $('scan-tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) {
      event.preventDefault();
      showScanTab(tab.dataset.tab);
    }
  });
  $('module-switch').addEventListener('click', (event) => {
    const button = event.target.closest('[data-module]');
    if (button) {
      showView(button.dataset.module);
    }
  });
  $('view-switch').addEventListener('click', (event) => {
    const button = event.target.closest('[data-view]');
    if (button) {
      showView(button.dataset.view);
    }
  });
  $('lang-button').addEventListener('click', toggleLang);
  $('print-button').addEventListener('click', print);
  $('snackbar-close').addEventListener('click', hideSnackbar);
}

async function init() {
  followSystemTheme();
  await setLang(detectLang());
  renderLangButton();
  renderTitle();
  bindEvents();

  const config = await loadConfig();
  enabledModules = config.modules;
  applyModules();
  const initialView = viewForPath(location.pathname, enabledModules, config.start);
  if (isModuleOn('scan')) {
    initScan({
      config, showSnackbar, showError, showScans: () => showView('scans'), openPrintQueue,
    });
  }
  if (!isModuleOn('print')) {
    showView(initialView);
    return;
  }

  initHistory({ showError, showSnackbar });
  initJobs();
  showView(initialView);
  state.merge = saved.merge;
  $('merge').checked = saved.merge;
  updateImagesPerSheetHelp();
  await loadPrintDefaults();
  await Promise.all([refreshFiles({ force: true }), loadPrinters()]);
  setInterval(() => refreshFiles(), POLL_INTERVAL_MS);
}

init();
