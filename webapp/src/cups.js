import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RUN_TIMEOUT_MS = 30_000;

const KEPT_OPTION_KEYS = [
  'PageSize',
  'Duplex',
  'ColorModel',
  'cupsPrintQuality',
  'print-quality',
  'print-color-mode',
  'sides',
  'InputSlot',
  'MediaType',
];

const PRINTER_NAME_PATTERN = /^[A-Za-z0-9._@-]+$/;
const OPTION_VALUE_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_COPIES = 99;
const MAX_LABEL_LENGTH = 127;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const GET_JOBS_TEST_FILE = fileURLToPath(new URL('./get-jobs.test', import.meta.url));
const GET_SUPPLIES_TEST_FILE = fileURLToPath(new URL('./get-supplies.test', import.meta.url));
const GET_PRINTER_TEST_FILE = fileURLToPath(new URL('./get-printer.test', import.meta.url));

// Hostname or IPv4, optionally with a port.
const ADDRESS_PATTERN = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;
const IPP_URI_PATTERN = /^ipp:\/\/([^/]+)\/ipp\/(print)?$/;
const IPP_PATHS = ['/ipp/print', '/ipp/'];
const PROBE_TIMEOUT_SECONDS = '5';
// ipptool -T does not bound the TCP connect (~30 s), so kill it ourselves.
const PROBE_KILL_MS = 8000;
const MAX_SUGGESTED_NAME_LENGTH = 40;

// Used when the printer reports no marker-low-levels.
const DEFAULT_LOW_LEVEL = 10;
const SUPPLY_TYPE_PATTERN = /^(toner|ink)/i;
const DEVICE_URI_PATTERN = /^ipps?:\/\/[A-Za-z0-9.:-]+\/[A-Za-z0-9._\/-]*$/;
const MARKER_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

// IPP job-state (name or enum number) -> state shown in the History.
const JOB_STATES = {
  'pending': 'queued',
  'pending-held': 'queued',
  'processing': 'printing',
  'processing-stopped': 'failed',
  'canceled': 'canceled',
  'aborted': 'failed',
  'completed': 'done',
  '3': 'queued',
  '4': 'queued',
  '5': 'printing',
  '6': 'failed',
  '7': 'canceled',
  '8': 'failed',
  '9': 'done',
};
const HIDDEN_REASONS = ['none', 'job-completed-successfully'];

export class CupsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CupsError';
  }
}

// Client input rejected before reaching CUPS (bad printer name, copies or option).
export class InvalidInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidInputError';
  }
}

// Runs a CUPS CLI tool against `server`. Resolves { stdout, stderr };
// rejects with CupsError(stderr) on non-zero exit, spawn failure or timeout.
export function runCommand(server, cmd, args, { input, timeoutMs = RUN_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      // C locale keeps CLI output in English, which the parsers below rely on.
      env: { ...process.env, CUPS_SERVER: server, LANG: 'C', LC_ALL: 'C' },
      timeout: timeoutMs,
      killSignal: 'SIGKILL', // ipptool defers SIGTERM until its connect attempt ends
    });

    let stdout = '';
    let stderr = '';
    let spawnError = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {}); // EPIPE if the tool exits before reading stdin
    child.on('error', (err) => { spawnError = err; });

    child.on('close', (code, signal) => {
      if (code === 0 && !spawnError) {
        resolve({ stdout, stderr });
        return;
      }
      const message = stderr.trim()
        || spawnError?.message
        || `${cmd} failed (${signal ?? `exit ${code}`})`;
      reject(new CupsError(message));
    });

    child.stdin.end(input);
  });
}

export function createCups({ server, run }) {
  const runTool = run ?? ((cmd, args, opts) => runCommand(server, cmd, args, opts));

  // lpstat -e exits 0 with empty output when the server is unreachable,
  // so callers check the scheduler first to report that as an error.
  async function assertSchedulerRunning() {
    const { stdout: status } = await runTool('lpstat', ['-r']);
    if (status.includes('scheduler is not running')) {
      throw new CupsError(status.trim());
    }
  }

  async function listPrinters() {
    await assertSchedulerRunning();
    // Queues we could not print to (see assertPrinterName) are not offered at all.
    const names = (await lpstatLines(['-e'])).filter((name) => PRINTER_NAME_PATTERN.test(name));
    const defaultName = await getDefaultPrinter();
    return Promise.all(names.map(async (name) => ({
      name,
      label: await getPrinterLabel(name),
      isDefault: name === defaultName,
    })));
  }

  // Human-readable name: the CUPS description, unless it is just the queue
  // name (CUPS's default), then the printer model, then the queue name.
  async function getPrinterLabel(name) {
    const { stdout } = await runTool('lpoptions', ['-p', name]);
    const info = readAttribute(stdout, 'printer-info');
    if (info && info !== name) {
      return info;
    }
    const model = readAttribute(stdout, 'printer-make-and-model');
    if (model) {
      return model.replace(/ - IPP Everywhere$/, '');
    }
    return name;
  }

  async function getDefaultPrinter() {
    const lines = await lpstatLines(['-d']);
    const prefix = 'system default destination: ';
    const line = lines.find((l) => l.startsWith(prefix));
    return line ? line.slice(prefix.length).trim() : null;
  }

  // lpstat exits non-zero with "No destinations added." when no queues exist.
  async function lpstatLines(args) {
    try {
      const { stdout } = await runTool('lpstat', args);
      return splitLines(stdout);
    } catch (err) {
      if (err instanceof CupsError && /No destinations added/i.test(err.message)) {
        return [];
      }
      throw err;
    }
  }

  async function printerExists(name) {
    await assertSchedulerRunning();
    const names = await lpstatLines(['-e']);
    return names.includes(name);
  }

  // Stores `label` as the CUPS description, so it persists in CUPS and shows in
  // its web UI too. An empty label resets it to the queue name, which
  // getPrinterLabel then replaces with the printer model.
  async function renamePrinter(name, label) {
    assertPrinterName(name);
    if (typeof label !== 'string') {
      throw new InvalidInputError('label must be a string');
    }
    const trimmed = label.trim();
    if (trimmed.length > MAX_LABEL_LENGTH || CONTROL_CHARS.test(trimmed)) {
      throw new InvalidInputError('invalid label');
    }
    // lpadmin -p creates the queue when it does not exist, so check first.
    if (!(await printerExists(name))) {
      throw new InvalidInputError(`unknown printer: ${name}`);
    }
    await runTool('lpadmin', ['-p', name, '-D', trimmed || name]);
  }

  async function getPrinterOptions(name) {
    assertPrinterName(name);
    const { stdout, stderr } = await runTool('lpoptions', ['-p', name, '-l']);
    // lpoptions exits 0 even on errors (e.g. unknown queue), reporting only on stderr.
    if (!stdout.trim() && stderr.trim()) {
      throw new CupsError(stderr.trim());
    }
    return splitLines(stdout)
      .map(parseOptionLine)
      .filter((option) => option && KEPT_OPTION_KEYS.includes(option.key));
  }

  async function printPdf(name, pdfBuffer, options, copies) {
    assertPrinterName(name);
    if (!Number.isInteger(copies) || copies < 1 || copies > MAX_COPIES) {
      throw new InvalidInputError('invalid copies');
    }

    const args = ['-d', name, '-n', String(copies)];
    for (const [key, value] of Object.entries(options)) {
      if (!KEPT_OPTION_KEYS.includes(key) || !OPTION_VALUE_PATTERN.test(String(value))) {
        throw new InvalidInputError('invalid option');
      }
      args.push('-o', `${key}=${value}`);
    }
    args.push('-');

    const { stdout } = await runTool('lp', args, { input: pdfBuffer });
    const match = stdout.match(/request id is (\S+)/);
    if (!match) {
      throw new CupsError(`unexpected lp output: ${stdout.trim()}`);
    }
    return { jobId: match[1] };
  }

  // Map of '<queue>-<job-id>' (as returned by lp) -> { state, message }.
  async function getJobStates() {
    const { stdout } = await runTool('ipptool', ['-c', `ipp://${server}/`, GET_JOBS_TEST_FILE]);
    return parseJobStates(stdout);
  }

  // Toner/ink levels of a queue; [] when none are known.
  async function getSupplies(name) {
    assertPrinterName(name);
    if (!(await printerExists(name))) {
      throw new InvalidInputError(`unknown printer: ${name}`);
    }
    const queueSupplies = await readSupplies(`ipp://${server}/printers/${name}`);
    if (queueSupplies.length > 0) {
      return queueSupplies;
    }
    // CUPS only learns the markers while printing, so ask the printer itself.
    const deviceUri = await getDeviceUri(name);
    if (!deviceUri) {
      return [];
    }
    try {
      return await readSupplies(deviceUri, { timeoutMs: PROBE_KILL_MS });
    } catch (err) {
      if (err instanceof CupsError) {
        return []; // printer off or unreachable: supplies are a nicety
      }
      throw err;
    }
  }

  async function readSupplies(uri, opts) {
    const { stdout } = await runTool('ipptool', ['-T', PROBE_TIMEOUT_SECONDS, '-c', uri, GET_SUPPLIES_TEST_FILE], opts);
    return parseSupplies(stdout);
  }

  // Network device URI of a queue ("device for NAME: URI"), else null.
  async function getDeviceUri(name) {
    const lines = await lpstatLines(['-v', name]);
    const uri = lines.find((line) => line.startsWith('device for'))?.split(/:\s+/).slice(1).join(': ');
    return DEVICE_URI_PATTERN.test(uri ?? '') ? uri : null;
  }

  // Asks the printer itself (not the local CUPS server) for its model.
  async function probePrinter(address) {
    if (typeof address !== 'string' || !ADDRESS_PATTERN.test(address)) {
      throw new InvalidInputError('invalid address');
    }
    for (const path of IPP_PATHS) {
      const uri = `ipp://${address}${path}`;
      try {
        const { stdout } = await runTool(
          'ipptool',
          ['-T', PROBE_TIMEOUT_SECONDS, '-c', uri, GET_PRINTER_TEST_FILE],
          { timeoutMs: PROBE_KILL_MS },
        );
        const model = parseProbedModel(stdout);
        return { uri, model, suggestedName: suggestPrinterName(model) };
      } catch (err) {
        if (!(err instanceof CupsError)) {
          throw err;
        }
      }
    }
    throw new CupsError(`Cannot reach a printer at ${address}`);
  }

  // lpadmin -p overwrites an existing queue, so the name must be free.
  async function addPrinter(name, uri) {
    assertPrinterName(name);
    if (!isIppUri(uri)) {
      throw new InvalidInputError('invalid printer uri');
    }
    if (await printerExists(name)) {
      throw new InvalidInputError(`printer exists: ${name}`);
    }
    await runTool('lpadmin', ['-p', name, '-E', '-v', uri, '-m', 'everywhere']);
  }

  async function removePrinter(name) {
    assertPrinterName(name);
    if (!(await printerExists(name))) {
      throw new InvalidInputError(`unknown printer: ${name}`);
    }
    await runTool('lpadmin', ['-x', name]);
  }

  return {
    listPrinters,
    printerExists,
    renamePrinter,
    getPrinterOptions,
    printPdf,
    getJobStates,
    getSupplies,
    probePrinter,
    addPrinter,
    removePrinter,
  };
}

export function mapJobState(state, reasons, message, pagesDone = null) {
  const shownReasons = reasons.filter((reason) => !HIDDEN_REASONS.includes(reason));
  return {
    state: JOB_STATES[String(state)] ?? 'archived',
    message: message || shownReasons.join(', '),
    pagesDone,
  };
}

// CUPS leaves the column empty (or absent) until it knows; that is "unknown", not 0 pages.
function parsePagesDone(value) {
  return /^\d+$/.test(value) ? Number(value) : null;
}

// Parses `ipptool -c` output of get-jobs.test: a header row, then one row per job.
export function parseJobStates(csv) {
  const states = new Map();
  const [header, ...rows] = splitLines(csv).map(parseCsvLine);
  if (!header) {
    return states;
  }
  for (const row of rows) {
    const job = Object.fromEntries(header.map((name, i) => [name, row[i] ?? '']));
    const queue = job['job-printer-uri'].split('/').pop();
    const reasons = job['job-state-reasons'].split(',').filter(Boolean);
    states.set(
      `${queue}-${job['job-id']}`,
      mapJobState(
        job['job-state'],
        reasons,
        job['job-printer-state-message'],
        parsePagesDone(job['job-impressions-completed']),
      ),
    );
  }
  return states;
}

// Parses `ipptool -c` output of get-supplies.test. Each marker-* column holds
// one comma-separated value per supply, in the same order.
export function parseSupplies(csv) {
  const [header, row] = splitLines(csv).map(parseCsvLine);
  if (!header || !row) {
    return [];
  }
  const column = (name) => (row[header.indexOf(name)] ?? '').split(',');
  const names = column('marker-names');
  const levels = column('marker-levels');
  const colors = column('marker-colors');
  const types = column('marker-types');
  const lowLevels = column('marker-low-levels');

  const supplies = [];
  names.forEach((name, i) => {
    const level = /^\d+$/.test(levels[i] ?? '') ? Number(levels[i]) : -1;
    const type = types[i] ?? '';
    if (!SUPPLY_TYPE_PATTERN.test(type) || level < 0 || level > 100) {
      return;
    }
    const lowLevel = /^\d+$/.test(lowLevels[i] ?? '') ? Number(lowLevels[i]) : DEFAULT_LOW_LEVEL;
    supplies.push({
      name,
      type,
      color: MARKER_COLOR_PATTERN.test(colors[i] ?? '') ? colors[i] : null,
      level,
      low: level <= lowLevel,
    });
  });
  return supplies;
}

// Splits one CSV line; fields may be double-quoted, with "" as an escaped quote.
function parseCsvLine(line) {
  const fields = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(field);
      field = '';
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

function isIppUri(uri) {
  const match = typeof uri === 'string' ? uri.match(IPP_URI_PATTERN) : null;
  return Boolean(match) && ADDRESS_PATTERN.test(match[1]);
}

// First data row of get-printer.test CSV output: model, then queue name.
function parseProbedModel(csv) {
  const [, row] = splitLines(csv).map(parseCsvLine);
  const model = row?.[0];
  if (!model) {
    throw new CupsError('printer did not report its model');
  }
  return model;
}

function suggestPrinterName(model) {
  return model
    .replace(/[^A-Za-z0-9._@-]+/g, '_')
    .slice(0, MAX_SUGGESTED_NAME_LENGTH);
}

function assertPrinterName(name) {
  if (typeof name !== 'string' || !PRINTER_NAME_PATTERN.test(name)) {
    throw new InvalidInputError('invalid printer name');
  }
}

// Reads `key` from `lpoptions -p` output: "key=value" or "key='value with spaces'".
function readAttribute(text, key) {
  const match = text.match(new RegExp(`(?:^|\\s)${key}=(?:'([^']*)'|(\\S*))`));
  if (!match) {
    return '';
  }
  return (match[1] ?? match[2]).trim();
}

function splitLines(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

// Parses "Key/Label: a *b c" into { key, label, default, choices }.
function parseOptionLine(line) {
  const colon = line.indexOf(':');
  if (colon === -1) {
    return null;
  }
  const head = line.slice(0, colon);
  const slash = head.indexOf('/');
  const key = slash === -1 ? head : head.slice(0, slash);
  const label = slash === -1 ? head : head.slice(slash + 1);

  let defaultChoice = null;
  const choices = line.slice(colon + 1).trim().split(/\s+/).filter(Boolean).map((choice) => {
    if (choice.startsWith('*')) {
      defaultChoice = choice.slice(1);
      return defaultChoice;
    }
    return choice;
  });

  return { key, label, default: defaultChoice ?? choices[0] ?? null, choices };
}
