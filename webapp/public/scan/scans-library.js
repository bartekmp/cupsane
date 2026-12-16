// Scans view: saved scans, newest first, with download, rename, delete and
// (with the print module on) "Send to print".

import { t, getLang, applyTranslations } from '../i18n.js';
import * as api from '../api.js';
import { confirmAction } from '../confirm.js';
import { formatBytes } from '../format.js';
import { openScanViewer, initScanViewer } from './scan-viewer.js';

const $ = (id) => document.getElementById(id);

let deps = {
  config: null,
  showSnackbar: () => {},
  showError: () => {},
  openPrintQueue: () => {},
};
let entries = [];
let totalBytes = 0;
let loadSeq = 0;
let renamingId = null;
// Card buttons ("<id>:<role>") whose request is still running. Cards are
// rebuilt on every render (e.g. a language switch), so this keeps them disabled.
const busyCardButtons = new Set();

// ---------- rendering ----------

function formatDate(ms) {
  return new Date(ms).toLocaleString(getLang());
}

function showFileIcon(card) {
  card.querySelector('[data-role="thumb"]').hidden = true;
  card.querySelector('[data-role="icon"]').hidden = false;
}

function entryCard(entry) {
  const fragment = $('scan-entry-template').content.cloneNode(true);
  applyTranslations(fragment);
  const card = fragment.querySelector('.scan-entry');
  const role = (name) => card.querySelector(`[data-role="${name}"]`);
  const fileName = `${entry.name}.${entry.ext}`;

  card.dataset.id = entry.id;
  // Text files have no thumbnail; a missing one shows the file icon too.
  if (entry.ext === 'txt') {
    showFileIcon(card);
  } else {
    role('thumb').src = api.scanThumbnailUrl(entry.id);
    role('thumb').addEventListener('error', () => showFileIcon(card), { once: true });
  }
  role('name').textContent = fileName;
  role('date').textContent = formatDate(entry.createdAt);
  role('details').textContent = `${formatBytes(entry.size, getLang())} · ${t('scans.pages', { count: entry.pageCount })}`;
  role('download').href = api.scanFileUrl(entry.id);
  role('download').download = fileName;
  role('print').hidden = !deps.config.modules.includes('print');
  for (const name of ['delete', 'print']) {
    role(name).disabled = busyCardButtons.has(`${entry.id}:${name}`);
  }
  return card;
}

function render() {
  const empty = entries.length === 0;
  $('scans-list').replaceChildren(...entries.map(entryCard));
  $('scans-empty').hidden = !empty;
  $('scans-total').hidden = empty;
  $('scans-total').textContent = t('scans.total', { size: formatBytes(totalBytes, getLang()) });
  $('scans-clear').hidden = empty;
}

// ---------- data ----------

async function loadScans() {
  const seq = ++loadSeq;
  $('scans-progress').hidden = false;
  try {
    const list = await api.listScans();
    if (seq !== loadSeq) {
      return; // a newer load started meanwhile
    }
    entries = list.entries;
    totalBytes = list.totalBytes;
    render();
  } catch (err) {
    if (seq === loadSeq) {
      deps.showError(err);
    }
  } finally {
    if (seq === loadSeq) {
      $('scans-progress').hidden = true;
    }
  }
}

// Runs one request with its button disabled; errors go to the snackbar.
// Resolves true when the request succeeded.
async function withButton(button, work) {
  button.disabled = true;
  try {
    await work();
    return true;
  } catch (err) {
    deps.showError(err);
    return false;
  } finally {
    button.disabled = false;
  }
}

// The card may be gone (deleted meanwhile); then there is nothing to update.
function setCardButtonDisabled(id, role, disabled) {
  const card = $('scans-list').querySelector(`.scan-entry[data-id="${CSS.escape(id)}"]`);
  const button = card?.querySelector(`[data-role="${role}"]`);
  if (button) {
    button.disabled = disabled;
  }
}

// Like withButton, but for a card button: the card may be rebuilt meanwhile,
// so the button is looked up again when the request ends.
async function withCardButton(id, role, work) {
  const key = `${id}:${role}`;
  busyCardButtons.add(key);
  setCardButtonDisabled(id, role, true);
  try {
    await work();
    return true;
  } catch (err) {
    deps.showError(err);
    return false;
  } finally {
    busyCardButtons.delete(key);
    setCardButtonDisabled(id, role, false);
  }
}

// ---------- actions ----------

async function deleteEntry(id) {
  const confirmed = await confirmAction({
    title: t('scans.deleteTitle'),
    text: t('scans.deleteText'),
    confirmLabel: t('scans.deleteConfirm'),
  });
  if (!confirmed) {
    return;
  }
  await withCardButton(id, 'delete', () => api.deleteScan(id));
  await loadScans();
}

async function clearAll() {
  const confirmed = await confirmAction({
    title: t('scans.clearTitle'),
    text: t('scans.clearText'),
    confirmLabel: t('scans.clearConfirm'),
  });
  if (!confirmed) {
    return;
  }
  await withButton($('scans-clear'), () => api.clearScans());
  await loadScans();
}

async function sendToPrint(id) {
  const sent = await withCardButton(id, 'print', () => api.printScan(id));
  if (sent) {
    deps.openPrintQueue();
    deps.showSnackbar(t('scans.printed'));
  }
}

// ---------- rename dialog ----------

function setRenameError(show) {
  $('scan-rename-field').classList.toggle('invalid', show);
  $('scan-rename-error').hidden = !show;
}

function openRename(id) {
  const entry = entries.find((e) => e.id === id);
  if (!entry) {
    return;
  }
  renamingId = id;
  setRenameError(false);
  $('scan-rename-input').value = entry.name;
  $('scan-rename-dialog').showModal();
  $('scan-rename-input').select();
}

async function submitRename(event) {
  event.preventDefault();
  const name = $('scan-rename-input').value.trim();
  if (name === '') {
    setRenameError(true);
    $('scan-rename-input').focus();
    return;
  }
  // Closed first: a snackbar would sit behind the modal dialog.
  $('scan-rename-dialog').close();
  try {
    await api.renameScan(renamingId, name);
    deps.showSnackbar(t('scans.renamed'));
  } catch (err) {
    deps.showError(err);
  }
  await loadScans();
}

function bindRename() {
  $('scan-rename-form').addEventListener('submit', submitRename);
  $('scan-rename-cancel').addEventListener('click', () => $('scan-rename-dialog').close());
  $('scan-rename-input').addEventListener('input', () => setRenameError(false));
}

// ---------- events ----------

function viewEntry(id) {
  const entry = entries.find((candidate) => candidate.id === id);
  if (entry) {
    openScanViewer(entry);
  }
}

function onListClick(event) {
  // The thumbnail opens the viewer too.
  const thumbnail = event.target.closest('.scan-entry-image');
  if (thumbnail) {
    viewEntry(thumbnail.closest('.scan-entry').dataset.id);
    return;
  }
  const button = event.target.closest('button[data-role]');
  if (!button) {
    return;
  }
  const id = button.closest('.scan-entry').dataset.id;
  if (button.dataset.role === 'view') {
    viewEntry(id);
  } else if (button.dataset.role === 'rename') {
    openRename(id);
  } else if (button.dataset.role === 'delete') {
    deleteEntry(id);
  } else if (button.dataset.role === 'print') {
    sendToPrint(id);
  }
}

// ---------- public ----------

export function initScansLibrary({ config, showSnackbar, showError, openPrintQueue }) {
  deps = { config, showSnackbar, showError, openPrintQueue };
  $('scans-list').addEventListener('click', onListClick);
  $('scans-clear').addEventListener('click', clearAll);
  bindRename();
  initScanViewer({ showError });
}

// (Re)loads the list, e.g. when the view is shown or another device saved scans.
export function showScansLibrary() {
  loadScans();
}

// Re-renders text not covered by data-i18n (dates, sizes) after a language switch.
export function refreshScansLanguage() {
  render();
}
