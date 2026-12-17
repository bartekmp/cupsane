import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_ID_LENGTH = 500;
const MAX_ENTRIES = 20;

// A PUT body that is not a valid { id, settings } pair.
export class InvalidDefaultsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidDefaultsError';
  }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Copies the keys of `checks` whose value passes its check, drops everything else.
export function pickKnownKeys(input, checks) {
  const picked = {};
  for (const [key, isValid] of Object.entries(checks)) {
    if (isValid(input[key])) {
      picked[key] = input[key];
    }
  }
  return picked;
}

// Defaults shared by every user, one JSON file: { <collection>: { <id>: settings } }.
// `collection` names the key in the file ('devices', 'printers'); `sanitize` cleans one
// entry's settings. Older files may hold other keys (e.g. lastDevice); they are ignored.
export function createDefaultsStore({ filePath, collection, sanitize }) {
  // Writes run one after another through this promise chain.
  let chain = Promise.resolve();
  function exclusive(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  // A missing or corrupt file is the same as no defaults yet.
  async function readEntries() {
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
      return {};
    }
    const entries = isPlainObject(parsed) ? parsed[collection] : null;
    if (!isPlainObject(entries)) {
      return {};
    }
    const clean = Object.entries(entries)
      .filter(([, settings]) => isPlainObject(settings))
      .map(([id, settings]) => [id, sanitize(settings)]);
    // fromEntries defines own properties, so an id like "__proto__" stays harmless.
    return Object.fromEntries(clean);
  }

  async function writeEntries(entries) {
    const tmpPath = `${filePath}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(tmpPath, JSON.stringify({ [collection]: entries }));
    await fs.rename(tmpPath, filePath);
  }

  // Replaces the defaults of ONE id and leaves the others as they are.
  function set(id, settings) {
    if (typeof id !== 'string' || id === '' || id.length > MAX_ID_LENGTH) {
      throw new InvalidDefaultsError('invalid id');
    }
    if (!isPlainObject(settings)) {
      throw new InvalidDefaultsError('settings must be an object');
    }
    const clean = sanitize(settings);
    return exclusive(async () => {
      const entries = await readEntries();
      if (!Object.hasOwn(entries, id) && Object.keys(entries).length >= MAX_ENTRIES) {
        throw new InvalidDefaultsError('too many entries');
      }
      await writeEntries(Object.fromEntries([...Object.entries(entries), [id, clean]]));
    });
  }

  return { get: readEntries, set };
}
