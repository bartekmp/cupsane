// Small display helpers for the History view.

const UNITS = ['B', 'KB', 'MB', 'GB'];

// 1536 -> '1.5 KB' ('1,5 KB' for lang 'pl'). 1 KB = 1024 B; one decimal above 1 KB, a trailing '.0' is dropped.
export function formatBytes(bytes, lang = 'en') {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) {
    return `${value} B`;
  }
  let text = value.toFixed(1).replace(/\.0$/, '');
  if (lang === 'pl') {
    text = text.replace('.', ',');
  }
  return `${text} ${UNITS[unit]}`;
}

// i18n key for a print job state (queued, printing, done, canceled, failed, archived).
export function formatStatus(state) {
  return `history.status.${state}`;
}

// Marker colour from the printer, usable in a style only when it is #rrggbb.
export function supplyColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : null;
}
