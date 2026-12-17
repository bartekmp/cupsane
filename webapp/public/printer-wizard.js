// "Add printer" dialog (<dialog id="add-printer-dialog"> in index.html).
// Network printer: probe an address (typed, or picked from mDNS discovery), then add the queue under a chosen name.

import { t, has } from './i18n.js';
import * as api from './api.js';
import { addDiscovered } from './batch-add.js';

const UNREACHABLE_PREFIX = 'Cannot reach a printer';
const NAME_TAKEN_PREFIX = 'printer exists:';

let errorText;
let onChange;
let uri = '';
let busy = false;
let discoverRun = 0;

const $ = (id) => document.getElementById(id);

// Translated text for known error codes, the server message for unknown ones.
function wizardErrorText(err) {
  if (err.code === 'cups_error' && err.message.startsWith(UNREACHABLE_PREFIX)) {
    return t('printer.add.unreachable');
  }
  if (err.code === 'invalid_request' && err.message.startsWith(NAME_TAKEN_PREFIX)) {
    return t('printer.add.nameTaken');
  }
  return has(`error.${err.code}`) ? errorText(err) : err.message;
}

function setNameError(text) {
  $('wizard-name-error').textContent = text;
  $('wizard-name-error').hidden = text === '';
  $('wizard-name-field').classList.toggle('invalid', text !== '');
}

function setBusy(value) {
  busy = value;
  $('wizard-progress').hidden = !value;
  $('wizard-progress-text').hidden = !value;
  $('wizard-find').disabled = value;
  $('wizard-discover').disabled = value;
  updateAddButton();
  updateSelection();
}

function updateAddButton() {
  $('wizard-add').disabled = busy || !uri || $('wizard-name').value.trim() === '';
}

function setAddressError(text) {
  $('wizard-address-error').textContent = text;
  $('wizard-address-error').hidden = text === '';
  $('wizard-address-field').classList.toggle('invalid', text !== '');
}

function showSelection({ selectedUri, model, name }) {
  uri = selectedUri;
  $('wizard-model').textContent = model;
  $('wizard-name').value = name;
  $('wizard-selection').hidden = false;
  updateAddButton();
}

function clearDiscovery() {
  rows = [];
  $('wizard-discovered-actions').hidden = true;
  $('wizard-add-selected').hidden = false;
  $('wizard-select-all').parentElement.hidden = false;
  $('wizard-select-all').disabled = false;
  $('wizard-cancel').textContent = t('rename.cancel');
  $('wizard-discovered').replaceChildren();
  $('wizard-discovered').hidden = true;
  $('wizard-discover-empty').hidden = true;
  $('wizard-discover-error').hidden = true;
}

let rows = [];

function selectedRows() {
  return rows.filter((row) => row.checkbox.checked);
}

function updateSelection() {
  const count = selectedRows().length;
  $('wizard-add-selected').textContent = t('printer.add.addSelected', { count });
  $('wizard-add-selected').disabled = busy || count === 0;
  $('wizard-select-all').checked = rows.length > 0 && count === rows.length;
}

function setRowState(row, state, err) {
  const text = {
    pending: t('printer.add.rowPending'),
    adding: t('printer.add.rowAdding'),
    added: t('printer.add.rowAdded'),
    failed: t('printer.add.rowFailed', { reason: err ? wizardErrorText(err) : '' }),
  };
  row.status.textContent = text[state];
  row.status.classList.toggle('failed', state === 'failed');
}

function discoveredRow(printer) {
  const item = document.createElement('li');

  const label = document.createElement('label');
  label.className = 'checkbox';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  label.append(checkbox, document.createElement('span'));

  const text = document.createElement('div');
  text.className = 'row-text';
  const title = document.createElement('strong');
  title.textContent = printer.name;
  const detail = document.createElement('div');
  const model = printer.model.trim();
  const showModel = model !== '' && model.toLowerCase() !== printer.name.trim().toLowerCase();
  detail.textContent = [`${printer.address}:${printer.port}`, showModel ? model : ''].filter(Boolean).join(' - ');
  const status = document.createElement('div');
  status.className = 'row-state';
  text.append(title, detail, status);
  item.append(label, text);

  // The checkbox handles its own clicks and Space; a click elsewhere on the row toggles it.
  item.addEventListener('click', (event) => {
    if (!label.contains(event.target) && !checkbox.disabled) {
      checkbox.click();
    }
  });
  checkbox.addEventListener('change', updateSelection);
  return { printer, item, checkbox, status };
}

function showDiscovered(printers) {
  rows = printers.map(discoveredRow);
  $('wizard-discovered').replaceChildren(...rows.map((row) => row.item));
  $('wizard-discovered').hidden = false;
  $('wizard-discovered-actions').hidden = false;
  updateSelection();
}

function setAllChecked(checked) {
  for (const row of rows) {
    row.checkbox.checked = checked;
  }
  updateSelection();
}

async function addSelected() {
  const chosen = selectedRows();
  if (busy || chosen.length === 0) {
    return;
  }
  const run = ++discoverRun;
  for (const row of rows) {
    row.checkbox.disabled = true;
  }
  $('wizard-select-all').disabled = true;
  for (const row of chosen) {
    setRowState(row, 'pending');
  }
  $('wizard-progress-text').textContent = t('printer.add.adding');
  setBusy(true);
  const rowOf = new Map(chosen.map((row) => [row.printer, row]));
  const added = await addDiscovered(chosen.map((row) => row.printer), {
    probe: api.probePrinter,
    add: api.addPrinter,
    isCancelled: () => run !== discoverRun,
    onState: (printer, state, err) => {
      if (run === discoverRun) {
        setRowState(rowOf.get(printer), state, err);
      }
    },
  });
  // Queues added before a cancel still need to show up in the main list.
  if (added.length > 0) {
    onChange();
  }
  if (run !== discoverRun) {
    return;
  }
  $('wizard-progress-text').textContent = t('printer.add.busy');
  $('wizard-add-selected').hidden = true;
  $('wizard-select-all').parentElement.hidden = true;
  $('wizard-cancel').textContent = t('printer.add.close');
  setBusy(false);
}

async function discover() {
  if (busy) {
    return;
  }
  clearDiscovery();
  setAddressError('');
  setNameError('');
  $('wizard-selection').hidden = true;
  uri = '';
  const run = ++discoverRun;
  $('wizard-progress-text').textContent = t('printer.add.discovering');
  setBusy(true);
  try {
    const { printers } = await api.discoverPrinters();
    // The dialog was closed or reopened meanwhile; drop the stale result.
    if (run !== discoverRun) {
      return;
    }
    if (printers.length === 0) {
      $('wizard-discover-empty').hidden = false;
    } else {
      showDiscovered(printers);
    }
  } catch (err) {
    if (run !== discoverRun) {
      return;
    }
    $('wizard-discover-error').textContent = wizardErrorText(err);
    $('wizard-discover-error').hidden = false;
  } finally {
    if (run === discoverRun) {
      $('wizard-progress-text').textContent = t('printer.add.busy');
      setBusy(false);
    }
  }
}

function resetDialog() {
  discoverRun++;
  uri = '';
  busy = false;
  $('wizard-address').value = '';
  $('wizard-name').value = '';
  $('wizard-selection').hidden = true;
  $('wizard-progress').hidden = true;
  $('wizard-progress-text').hidden = true;
  $('wizard-find').disabled = false;
  $('wizard-discover').disabled = false;
  clearDiscovery();
  setAddressError('');
  setNameError('');
  updateAddButton();
}

async function findPrinter() {
  const address = $('wizard-address').value.trim();
  if (!address || busy) {
    return;
  }
  setAddressError('');
  setNameError('');
  $('wizard-selection').hidden = true;
  uri = '';
  setBusy(true);
  try {
    const found = await api.probePrinter(address);
    showSelection({ selectedUri: found.uri, model: found.model, name: found.suggestedName });
  } catch (err) {
    setAddressError(wizardErrorText(err));
  } finally {
    setBusy(false);
  }
}

async function addPrinter() {
  if ($('wizard-add').disabled) {
    return;
  }
  setNameError('');
  setBusy(true);
  try {
    const added = await api.addPrinter($('wizard-name').value.trim(), uri);
    $('add-printer-dialog').close();
    onChange(added.name);
  } catch (err) {
    setNameError(wizardErrorText(err));
  } finally {
    setBusy(false);
  }
}

function pressedEnter(handler) {
  return (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handler();
    }
  };
}

export function initPrinterWizard({ errorText: errorTextFn, onChange: onChangeFn }) {
  errorText = errorTextFn;
  onChange = onChangeFn;

  const dialog = $('add-printer-dialog');
  dialog.addEventListener('close', resetDialog);
  $('wizard-cancel').addEventListener('click', () => dialog.close());
  $('wizard-find').addEventListener('click', findPrinter);
  $('wizard-discover').addEventListener('click', discover);
  $('wizard-add-selected').addEventListener('click', addSelected);
  $('wizard-select-all').addEventListener('change', (event) => setAllChecked(event.target.checked));
  $('wizard-add').addEventListener('click', addPrinter);
  $('wizard-address').addEventListener('keydown', pressedEnter(findPrinter));
  $('wizard-address').addEventListener('input', () => {
    setAddressError('');
  });
  $('wizard-name').addEventListener('keydown', pressedEnter(addPrinter));
  $('wizard-name').addEventListener('input', () => {
    setNameError('');
    updateAddButton();
  });
}

export function openPrinterWizard() {
  resetDialog();
  $('add-printer-dialog').showModal();
  $('wizard-address').focus();
}
