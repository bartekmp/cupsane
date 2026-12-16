// "Add printer" dialog (<dialog id="add-printer-dialog"> in index.html).
// Network printer: probe an address, then add the queue under a chosen name.
// USB printer: pick one from the server's list, then add it the same way.

import { t } from './i18n.js';
import * as api from './api.js';

const UNREACHABLE_PREFIX = 'Cannot reach a printer';

let showError;
let onChange;
let uri = '';
let busy = false;

const $ = (id) => document.getElementById(id);

// Same character rule as the server: [A-Za-z0-9._@-], no leading "-" or ".".
export function suggestNameFromLabel(label) {
  return label
    .replace(/[^A-Za-z0-9._@-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[-.]+/, '');
}

function probeErrorText(err) {
  if (err.code === 'cups_error' && err.message.startsWith(UNREACHABLE_PREFIX)) {
    return t('printer.add.unreachable');
  }
  return err.message;
}

function setBusy(value) {
  busy = value;
  $('wizard-progress').hidden = !value;
  $('wizard-progress-text').hidden = !value;
  $('wizard-find').disabled = value;
  updateAddButton();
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

function resetDialog() {
  uri = '';
  busy = false;
  $('wizard-address').value = '';
  $('wizard-name').value = '';
  $('wizard-selection').hidden = true;
  $('wizard-usb').hidden = true;
  $('wizard-usb-list').replaceChildren();
  $('wizard-progress').hidden = true;
  $('wizard-progress-text').hidden = true;
  $('wizard-find').disabled = false;
  setAddressError('');
  updateAddButton();
}

async function findPrinter() {
  const address = $('wizard-address').value.trim();
  if (!address || busy) {
    return;
  }
  setAddressError('');
  $('wizard-selection').hidden = true;
  uri = '';
  setBusy(true);
  try {
    const found = await api.probePrinter(address);
    showSelection({ selectedUri: found.uri, model: found.model, name: found.suggestedName });
  } catch (err) {
    setAddressError(probeErrorText(err));
  } finally {
    setBusy(false);
  }
}

function renderUsbPrinters(printers) {
  $('wizard-usb').hidden = printers.length === 0;
  const buttons = printers.map((printer) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'border small-round';
    button.textContent = printer.label;
    button.addEventListener('click', () => {
      setAddressError('');
      showSelection({
        selectedUri: printer.uri,
        model: printer.label,
        name: suggestNameFromLabel(printer.label),
      });
    });
    return button;
  });
  $('wizard-usb-list').replaceChildren(...buttons);
}

async function loadUsbPrinters() {
  try {
    renderUsbPrinters(await api.listUsbPrinters());
  } catch (err) {
    console.error(err);
    renderUsbPrinters([]);
  }
}

async function addPrinter() {
  if ($('wizard-add').disabled) {
    return;
  }
  setBusy(true);
  try {
    const added = await api.addPrinter($('wizard-name').value.trim(), uri);
    $('add-printer-dialog').close();
    onChange(added.name);
  } catch (err) {
    showError(err);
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

export function initPrinterWizard({ showError: showErrorFn, onChange: onChangeFn }) {
  showError = showErrorFn;
  onChange = onChangeFn;

  const dialog = $('add-printer-dialog');
  dialog.addEventListener('close', resetDialog);
  $('wizard-cancel').addEventListener('click', () => dialog.close());
  $('wizard-find').addEventListener('click', findPrinter);
  $('wizard-add').addEventListener('click', addPrinter);
  $('wizard-address').addEventListener('keydown', pressedEnter(findPrinter));
  $('wizard-address').addEventListener('input', () => {
    setAddressError('');
  });
  $('wizard-name').addEventListener('keydown', pressedEnter(addPrinter));
  $('wizard-name').addEventListener('input', updateAddButton);
}

export function openPrinterWizard() {
  resetDialog();
  $('add-printer-dialog').showModal();
  $('wizard-address').focus();
  loadUsbPrinters();
}
