// Save panel at the bottom of the Pages column: format, quality, file name,
// "Keep pages after saving" and Save. Format and quality are part of the
// selected scanner's settings (scan-settings.js); without a scanner they are
// kept here until one loads.

import { t } from '../i18n.js';
import * as api from '../api.js';
import { SCAN_FORMATS, saveFormats, defaultScanName } from './scan-settings.js';

const $ = (id) => document.getElementById(id);

let deps = {
  config: null,
  state: null,
  remember: () => {},
  showSnackbar: () => {},
  showError: () => {},
  onSaved: () => {},
};
const fallbackChoice = { format: 'pdf', quality: SCAN_FORMATS.pdf[0] };
let saving = false;
let pageCount = 0;

// The object format and quality are read from and written to.
function choice() {
  return deps.state.settings ?? fallbackChoice;
}

function optionElement(value, i18nKey) {
  const option = document.createElement('option');
  option.value = value;
  option.dataset.i18n = i18nKey;
  option.textContent = t(i18nKey);
  return option;
}

// A saved OCR format is not offered when the server has no tesseract: fall back to PDF.
function useOfferedFormat(formats) {
  const target = choice();
  if (!formats.includes(target.format)) {
    target.format = 'pdf';
    target.quality = SCAN_FORMATS.pdf[0];
  }
}

function renderFormats() {
  const formats = saveFormats(deps.config.ocr);
  useOfferedFormat(formats);
  const { format, quality } = choice();
  $('scan-format').replaceChildren(...formats.map((f) => optionElement(f, `scan.format.${f}`)));
  $('scan-format').value = format;

  const qualities = SCAN_FORMATS[format];
  $('scan-quality-field').hidden = qualities.length === 0;
  $('scan-quality').replaceChildren(...qualities.map((q) => optionElement(q, `scan.quality.${q}`)));
  $('scan-quality').value = quality ?? '';
}

function renderButton() {
  $('scan-save-button').disabled = saving || pageCount === 0;
  $('scan-save-progress').hidden = !saving;
}

// The placeholder follows the clock, so it is recomputed whenever the panel is rendered.
function renderName() {
  $('scan-name').placeholder = defaultScanName(new Date());
}

function selectFormat(format) {
  const target = choice();
  target.format = format;
  target.quality = SCAN_FORMATS[format][0] ?? null;
  deps.remember({ format: target.format, quality: target.quality });
  renderFormats();
}

function selectQuality(quality) {
  choice().quality = quality;
  deps.remember({ quality });
}

async function save() {
  const keepBatch = $('scan-keep').checked;
  const { format, quality } = choice();
  const request = { format, quality, keepBatch };
  // Always send a name: the server's clock may be in another time zone than the browser's.
  const typedName = $('scan-name').value.trim();
  request.name = typedName !== '' ? typedName : defaultScanName(new Date());

  saving = true;
  renderButton();
  let entries;
  try {
    entries = await api.saveScan(request);
  } catch (err) {
    deps.showError(err);
    return;
  } finally {
    saving = false;
    renderButton();
  }

  $('scan-name').value = '';
  renderName();
  if (entries.length === 1) {
    deps.showSnackbar(t('scan.save.done'));
  } else {
    deps.showSnackbar(t('scan.save.doneMany', { count: entries.length }));
  }
  deps.onSaved({ keepBatch });
}

// ---------- public ----------

export function initSave({ config, state, remember, showSnackbar, showError, onSaved }) {
  deps = { config, state, remember, showSnackbar, showError, onSaved };
  $('scan-format').addEventListener('change', (event) => selectFormat(event.target.value));
  $('scan-quality').addEventListener('change', (event) => selectQuality(event.target.value));
  $('scan-save-button').addEventListener('click', save);
  renderSave();
}

// The batch changed: the panel is shown only when there is something to save.
export function setSavePageCount(count) {
  pageCount = count;
  $('scan-save').hidden = count === 0;
  renderName();
  renderButton();
}

// Called when the scanner's settings (and so format and quality) were loaded.
export function renderSave() {
  renderFormats();
  renderName();
  renderButton();
}
