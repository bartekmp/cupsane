// Toner/ink levels of the selected printer, shown under the printer select.
// Only a nicety: an empty list or a failed request shows nothing.

import { t } from './i18n.js';
import * as api from './api.js';
import { supplyColor } from './format.js';

let loadRun = 0;

const $ = (id) => document.getElementById(id);

function renderSupply(supply) {
  const row = document.createElement('div');
  row.className = 'supply';
  if (supply.low) {
    row.classList.add('low');
    row.title = t('supplies.low');
  }

  const label = document.createElement('span');
  label.className = 'supply-name';
  label.textContent = supply.name;

  const bar = document.createElement('progress');
  bar.max = 100;
  bar.value = supply.level;
  const color = supplyColor(supply.color);
  if (color) {
    bar.style.setProperty('--supply-color', color);
  }

  const percent = document.createElement('span');
  percent.className = 'supply-percent';
  percent.textContent = `${supply.level}%`;

  row.append(label, bar, percent);
  return row;
}

function renderSupplies(supplies) {
  const box = $('supplies');
  box.replaceChildren(...supplies.map(renderSupply));
  box.setAttribute('aria-label', t('supplies.title'));
  box.hidden = supplies.length === 0;
}

export async function loadSupplies(printer) {
  const run = ++loadRun;
  let supplies = [];
  if (printer) {
    try {
      supplies = (await api.getSupplies(printer)).supplies;
    } catch {
      supplies = [];
    }
  }
  if (run === loadRun) {
    renderSupplies(supplies);
  }
}
