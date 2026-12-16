// Print settings remembered in the browser, so a reload keeps them.
// Layout and printer options are kept per printer; the last printer and the
// merge switch are global. Copies are deliberately not kept.

const STORAGE_KEY = 'webapp.settings';
const ORIENTATIONS = ['auto', 'portrait', 'landscape'];
const MAX_MARGIN_MM = 50;
const IMAGES_PER_SHEET = [1, 2, 4];

function emptySettings() {
  return { lastPrinter: '', merge: true, printers: {} };
}

export function readSettings(storage) {
  let parsed;
  try {
    parsed = JSON.parse(storage.getItem(STORAGE_KEY));
  } catch {
    return emptySettings();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptySettings();
  }
  return {
    lastPrinter: typeof parsed.lastPrinter === 'string' ? parsed.lastPrinter : '',
    merge: typeof parsed.merge === 'boolean' ? parsed.merge : true,
    printers: parsed.printers && typeof parsed.printers === 'object' ? parsed.printers : {},
  };
}

export function writeSettings(storage, settings) {
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

// Name of the printer to select: the last used one if it still exists,
// otherwise the CUPS default, otherwise the first one ('' when there are none).
export function pickPrinter(printers, lastPrinter) {
  const last = printers.find((printer) => printer.name === lastPrinter);
  const preferred = last ?? printers.find((printer) => printer.isDefault) ?? printers[0];
  return preferred?.name ?? '';
}

export function restoreLayout(saved) {
  const orientation = ORIENTATIONS.includes(saved?.orientation) ? saved.orientation : 'auto';

  let marginMm = 0;
  const margin = saved?.marginMm;
  if (Number.isInteger(margin) && margin >= 0 && margin <= MAX_MARGIN_MM) {
    marginMm = margin;
  }

  const fit = typeof saved?.fit === 'boolean' ? saved.fit : true;
  const imagesPerSheet = IMAGES_PER_SHEET.includes(saved?.imagesPerSheet) ? saved.imagesPerSheet : 1;
  return { orientation, marginMm, fit, imagesPerSheet };
}

// Saved choice per option when the printer still offers it, else its default.
export function restoreOptionValues(options, saved) {
  const values = {};
  for (const option of options) {
    const savedValue = saved?.[option.key];
    if (option.choices.includes(savedValue)) {
      values[option.key] = savedValue;
    } else {
      values[option.key] = option.default ?? option.choices[0];
    }
  }
  return values;
}
