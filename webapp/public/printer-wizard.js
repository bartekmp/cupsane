// "Add printer" dialog (<dialog id="add-printer-dialog"> in index.html).
// Network printer: probe an address, then add the queue under a chosen name.

import { t, has } from './i18n.js';
import * as api from './api.js';

const UNREACHABLE_PREFIX = 'Cannot reach a printer';
const NAME_TAKEN_PREFIX = 'printer exists:';

let errorText;
let onChange;
let uri = '';
let busy = false;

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
  $('wizard-progress').hidden = true;
  $('wizard-progress-text').hidden = true;
  $('wizard-find').disabled = false;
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
