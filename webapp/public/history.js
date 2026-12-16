// History view: list of printed entries with job status, downloads,
// "Print again" and delete. Job status is polled while the view is visible.

import { t, has, getLang, applyTranslations } from './i18n.js';
import * as api from './api.js';
import { confirmAction } from './confirm.js';
import { formatBytes, formatStatus } from './format.js';

const STATUS_POLL_MS = 10_000;
// Printer-specific option keys shown in the settings summary.
const DUPLEX_KEYS = ['Duplex', 'sides'];
const COLOR_KEYS = ['ColorModel', 'print-color-mode'];
const STATUS_CHIP_CLASSES = {
  queued: 'secondary-container',
  printing: 'tertiary-container',
  done: 'primary',
  canceled: 'surface-variant',
  failed: 'error',
  archived: 'surface-variant',
};

const $ = (id) => document.getElementById(id);

let deps = { showError: () => {}, showSnackbar: () => {} };
let entries = [];
let pollTimer = null;
let pollInFlight = false;
let loadSeq = 0;

// ---------- formatting ----------

function formatDate(ms) {
  return new Date(ms).toLocaleString(getLang());
}

function choiceLabel(optionKey, choice) {
  const key = `value.${optionKey}.${choice}`;
  return has(key) ? t(key) : choice;
}

// "Two-sided: Long edge" for the first of `keys` present in the options, else null.
function optionSummary(options, keys) {
  const key = keys.find((name) => options[name] !== undefined);
  if (!key) {
    return null;
  }
  return `${t(`option.${key}`)}: ${choiceLabel(key, options[key])}`;
}

function settingsSummary(settings) {
  const { copies, layout, options } = settings;
  const parts = [
    t('history.copies', { count: copies }),
    optionSummary(options, DUPLEX_KEYS),
    optionSummary(options, COLOR_KEYS),
    `${t('option.PageSize')}: ${layout.paper}`,
  ];
  if (layout.imagesPerSheet > 1) {
    parts.push(`${t('settings.imagesPerSheet')}: ${layout.imagesPerSheet}`);
  }
  return parts.filter((part) => part !== null).join(' · ');
}

function requesterText(requester) {
  const parts = [requester.hostname ?? requester.ip, requester.device];
  return parts.filter(Boolean).join(' · ');
}

function reprintOfText(reprintOf) {
  const original = entries.find((entry) => entry.id === reprintOf);
  if (!original) {
    return t('history.reprintOfDeleted');
  }
  return t('history.reprintOf', { date: formatDate(original.printedAt) });
}

// ---------- rendering ----------

function downloadLink(url, filename) {
  const link = document.createElement('a');
  link.className = 'button circle transparent';
  link.href = url;
  link.download = filename ?? '';
  link.title = t('history.download');
  link.setAttribute('aria-label', t('history.download'));
  const icon = document.createElement('i');
  icon.textContent = 'download';
  link.append(icon);
  return link;
}

function historyRow(text, link) {
  const label = document.createElement('div');
  label.className = 'max history-row-label';
  label.textContent = text;
  const row = document.createElement('li');
  row.className = 'history-row';
  row.append(label, link);
  return row;
}

function jobRow(entry, job, index) {
  const text = t('history.job', { n: index + 1, count: job.pageCount });
  const row = historyRow(text, downloadLink(api.historyJobUrl(entry.id, index)));

  const chip = document.createElement('span');
  chip.className = 'chip small no-margin history-status';
  chip.dataset.cupsJobId = job.cupsJobId;
  chip.hidden = true;
  const message = document.createElement('div');
  message.className = 'history-status-message';
  message.dataset.cupsJobId = job.cupsJobId;
  message.hidden = true;

  row.querySelector('.history-row-label').append(message);
  row.insertBefore(chip, row.lastChild);
  return row;
}

function fileRow(entry, file, index) {
  const text = `${file.name} · ${formatBytes(file.size, getLang())}`;
  return historyRow(text, downloadLink(api.historyFileUrl(entry.id, index), file.name));
}

function entryCard(entry) {
  const fragment = $('history-entry-template').content.cloneNode(true);
  applyTranslations(fragment);
  const card = fragment.querySelector('.history-entry');
  const role = (name) => card.querySelector(`[data-role="${name}"]`);

  card.dataset.id = entry.id;
  role('date').textContent = formatDate(entry.printedAt);
  role('printer').textContent = entry.printer.label ?? entry.printer.name;
  role('requester').textContent = requesterText(entry.requester);
  role('summary').textContent = settingsSummary(entry.settings);
  if (entry.reprintOf) {
    role('reprint-of').hidden = false;
    role('reprint-of').textContent = reprintOfText(entry.reprintOf);
  }
  role('jobs').replaceChildren(...entry.jobs.map((job, index) => jobRow(entry, job, index)));
  role('files').replaceChildren(...entry.files.map((file, index) => fileRow(entry, file, index)));
  return card;
}

function renderEntries(totalBytes) {
  const empty = entries.length === 0;
  $('history-list').replaceChildren(...entries.map(entryCard));
  $('history-empty').hidden = !empty;
  $('history-total').hidden = empty;
  $('history-total').textContent = t('history.total', { size: formatBytes(totalBytes, getLang()) });
  $('history-clear').hidden = empty;
}

// `statuses` is { [cupsJobId]: { state, message } }, or null when CUPS could
// not be asked: then no chips are shown.
function renderStatuses(statuses) {
  for (const chip of $('history-list').querySelectorAll('.history-status')) {
    const status = statuses?.[chip.dataset.cupsJobId];
    chip.hidden = !status;
    if (status) {
      chip.className = `chip small no-margin history-status ${STATUS_CHIP_CLASSES[status.state] ?? ''}`;
      chip.textContent = t(formatStatus(status.state));
    }
  }
  for (const message of $('history-list').querySelectorAll('.history-status-message')) {
    const status = statuses?.[message.dataset.cupsJobId];
    const show = status?.state === 'failed' && Boolean(status.message);
    message.hidden = !show;
    message.textContent = show ? status.message : '';
  }
}

// ---------- data ----------

async function fetchStatuses() {
  try {
    return await api.historyStatus();
  } catch {
    return null;
  }
}

async function loadHistory() {
  const seq = ++loadSeq;
  $('history-progress').hidden = false;
  try {
    const [history, statuses] = await Promise.all([api.listHistory(), fetchStatuses()]);
    if (seq !== loadSeq) {
      return; // a newer load started meanwhile
    }
    entries = history.entries;
    renderEntries(history.totalBytes);
    renderStatuses(statuses);
  } catch (err) {
    if (seq === loadSeq) {
      deps.showError(err);
    }
  } finally {
    if (seq === loadSeq) {
      $('history-progress').hidden = true;
    }
  }
}

// Skips a tick while the previous request still runs, so ipptool runs never overlap.
async function pollStatuses() {
  if (pollInFlight) {
    return;
  }
  pollInFlight = true;
  try {
    renderStatuses(await fetchStatuses());
  } finally {
    pollInFlight = false;
  }
}

// ---------- actions ----------

function findEntry(id) {
  return entries.find((entry) => entry.id === id);
}

async function reprintEntry(id, button) {
  const entry = findEntry(id);
  if (!entry) {
    return;
  }
  const confirmed = await confirmAction({
    title: t('history.reprintTitle'),
    text: t('history.reprintText', {
      printer: entry.printer.label ?? entry.printer.name,
      copies: entry.settings.copies,
    }),
    confirmLabel: t('history.reprintConfirm'),
  });
  if (!confirmed) {
    return;
  }
  button.disabled = true;
  try {
    const { historyError } = await api.reprint(id);
    if (historyError) {
      deps.showSnackbar(t('print.historyError'), { error: true });
    } else {
      deps.showSnackbar(t('history.reprintDone'));
    }
  } catch (err) {
    if (err.code === 'printer_missing') {
      deps.showSnackbar(t('history.printerMissing'), { error: true });
    } else {
      deps.showError(err);
    }
  } finally {
    button.disabled = false;
  }
  await loadHistory();
}

async function deleteEntry(id, button) {
  const confirmed = await confirmAction({
    title: t('history.deleteTitle'),
    text: t('history.deleteText'),
    confirmLabel: t('history.deleteConfirm'),
  });
  if (!confirmed) {
    return;
  }
  button.disabled = true;
  try {
    await api.deleteHistoryEntry(id);
  } catch (err) {
    deps.showError(err);
  } finally {
    button.disabled = false;
  }
  await loadHistory();
}

async function clearAll() {
  const confirmed = await confirmAction({
    title: t('history.clearTitle'),
    text: t('history.clearText'),
    confirmLabel: t('history.clearConfirm'),
  });
  if (!confirmed) {
    return;
  }
  const button = $('history-clear');
  button.disabled = true;
  try {
    await api.clearHistory();
  } catch (err) {
    deps.showError(err);
  } finally {
    button.disabled = false;
  }
  await loadHistory();
}

function onListClick(event) {
  const button = event.target.closest('button[data-role]');
  if (!button) {
    return;
  }
  const id = button.closest('.history-entry').dataset.id;
  if (button.dataset.role === 'reprint') {
    reprintEntry(id, button);
  } else if (button.dataset.role === 'delete') {
    deleteEntry(id, button);
  }
}

// ---------- public ----------

export function initHistory({ showError, showSnackbar }) {
  deps = { showError, showSnackbar };
  $('history-list').addEventListener('click', onListClick);
  $('history-clear').addEventListener('click', clearAll);
}

// Shows the view, (re)loads the list and starts status polling.
// Calling it again while visible reloads, e.g. after a language change.
export function showHistory() {
  $('history-view').hidden = false;
  clearInterval(pollTimer);
  pollTimer = setInterval(pollStatuses, STATUS_POLL_MS);
  loadHistory();
}

export function hideHistory() {
  $('history-view').hidden = true;
  clearInterval(pollTimer);
  pollTimer = null;
}
