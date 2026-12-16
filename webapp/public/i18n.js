const SUPPORTED_LANGS = ['pl', 'en'];
const STORAGE_KEY = 'webapp.lang';

let currentLang = 'en';
let dictionary = {};

// Saved choice first, then the browser language (pl* -> pl, anything else -> en).
export function detectLang() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (SUPPORTED_LANGS.includes(saved)) {
    return saved;
  }
  return navigator.language?.toLowerCase().startsWith('pl') ? 'pl' : 'en';
}

export async function setLang(lang) {
  const response = await fetch(`/i18n/${lang}.json`);
  dictionary = await response.json();
  currentLang = lang;
  localStorage.setItem(STORAGE_KEY, lang);
  document.documentElement.lang = lang;
  applyTranslations(document);
}

export function getLang() {
  return currentLang;
}

export function has(key) {
  return key in dictionary;
}

// t('files.pages', { count: 3 }) replaces {count} in the translated text.
// Missing keys return the key itself so gaps are visible instead of blank.
export function t(key, params = {}) {
  const text = dictionary[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
}

// Fills elements marked with data-i18n (text) and data-i18n-title (tooltip + aria-label).
export function applyTranslations(root) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const text = t(el.dataset.i18nTitle);
    el.title = text;
    el.setAttribute('aria-label', text);
  }
}
