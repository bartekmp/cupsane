// Two tiers of settings per device (scanner or printer): the server's defaults, shared by
// everyone, and this browser's overrides, which hold only the fields the user changed.
// The effective value of a field is override ?? default ?? the device's own default; the
// last step is the device-specific restore code. Pure functions, no DOM.

// A key holding { name: value } choices, merged per choice instead of replaced.
const CHOICES_KEY = 'optionValues';

// `defaults` with the user's `overrides` on top, per field.
export function mergeSettings(defaults, overrides) {
  const merged = { ...defaults, ...overrides };
  if (defaults?.[CHOICES_KEY] || overrides?.[CHOICES_KEY]) {
    merged[CHOICES_KEY] = { ...defaults?.[CHOICES_KEY], ...overrides?.[CHOICES_KEY] };
  }
  return merged;
}

// `byId` (id -> overrides) with `changes` added to the overrides of `id`.
// Only the changed fields are written.
export function withOverride(byId, id, changes) {
  return { ...byId, [id]: mergeSettings(byId[id], changes) };
}

export function withoutOverride(byId, id) {
  const rest = { ...byId };
  delete rest[id];
  return rest;
}

export function hasOverride(byId, id) {
  return Object.keys(byId[id] ?? {}).length > 0;
}
