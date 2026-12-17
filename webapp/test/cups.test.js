import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  createCups, CupsError, InvalidInputError, mapJobState, parseJobStates, parseSupplies, runCommand,
} from '../src/cups.js';

function fakeRun(responses) {
  const calls = [];
  async function run(cmd, args, opts = {}) {
    calls.push({ cmd, args, opts });
    const key = `${cmd} ${args.join(' ')}`;
    const response = responses[key];
    if (response instanceof Error) {
      throw response;
    }
    if (response === undefined) {
      throw new Error(`unexpected call: ${key}`);
    }
    if (typeof response === 'object') {
      return response;
    }
    return { stdout: response, stderr: '' };
  }
  run.calls = calls;
  return run;
}

const LPOPTIONS = [
  'PageSize/Media Size: *A4 Letter Legal',
  'Duplex/2-Sided Printing: *None DuplexNoTumble DuplexTumble',
  'ColorModel/Output Mode: *RGB Gray',
  'Resolution/Resolution: *600dpi',
  '',
].join('\n');

// printer-info equal to the queue name is CUPS's default, so the model is shown instead.
const OFFICE_INFO = "printer-info=Office printer-make-and-model='HL-L2350DW series - IPP Everywhere' printer-state=3\n";
const HP_INFO = "printer-info='Kitchen laser' printer-make-and-model='HP LaserJet' printer-state=3\n";

test('listPrinters falls back to the queue name without info or model', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': 'Raw\n',
    'lpstat -d': 'no system default destination\n',
    'lpoptions -p Raw': 'printer-info=Raw printer-location printer-state=3\n',
  });
  const cups = createCups({ server: 'h:631', run });
  assert.deepEqual(await cups.listPrinters(), [{ name: 'Raw', label: 'Raw', isDefault: false }]);
});

test('listPrinters returns names, labels and default flag', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': 'Office\nHP_27\n',
    'lpstat -d': 'system default destination: HP_27\n',
    'lpoptions -p Office': OFFICE_INFO,
    'lpoptions -p HP_27': HP_INFO,
  });
  const cups = createCups({ server: 'h:631', run });
  assert.deepEqual(await cups.listPrinters(), [
    { name: 'Office', label: 'HL-L2350DW series', isDefault: false },
    { name: 'HP_27', label: 'Kitchen laser', isDefault: true },
  ]);
});

test('listPrinters handles no system default', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': 'Office\n',
    'lpstat -d': 'no system default destination\n',
    'lpoptions -p Office': OFFICE_INFO,
  });
  const cups = createCups({ server: 'h:631', run });
  assert.deepEqual(await cups.listPrinters(), [{ name: 'Office', label: 'HL-L2350DW series', isDefault: false }]);
});

test('listPrinters hides queues with unsupported names', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': 'Office\nbad;name\nHP_27\n',
    'lpstat -d': 'system default destination: HP_27\n',
    'lpoptions -p Office': OFFICE_INFO,
    'lpoptions -p HP_27': HP_INFO,
  });
  const cups = createCups({ server: 'h:631', run });
  assert.deepEqual(await cups.listPrinters(), [
    { name: 'Office', label: 'HL-L2350DW series', isDefault: false },
    { name: 'HP_27', label: 'Kitchen laser', isDefault: true },
  ]);
});

test('listPrinters treats "No destinations added" as empty', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': new CupsError('lpstat: No destinations added.'),
    'lpstat -d': new CupsError('lpstat: No destinations added.'),
  });
  const cups = createCups({ server: 'h:631', run });
  assert.deepEqual(await cups.listPrinters(), []);
});

test('listPrinters rejects when scheduler is not running', async () => {
  const run = fakeRun({ 'lpstat -r': 'scheduler is not running\n' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.listPrinters(), {
    name: 'CupsError',
    message: 'scheduler is not running',
  });
  assert.equal(run.calls.length, 1);
});

test('listPrinters rejects with CupsError when run fails', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': new CupsError('lpstat: Unable to connect to server'),
  });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.listPrinters(), (err) => {
    assert.ok(err instanceof CupsError);
    assert.equal(err.message, 'lpstat: Unable to connect to server');
    return true;
  });
});

test('getPrinterOptions keeps whitelisted keys with defaults', async () => {
  const run = fakeRun({ 'lpoptions -p HP_27 -l': LPOPTIONS });
  const cups = createCups({ server: 'h:631', run });
  const options = await cups.getPrinterOptions('HP_27');
  assert.deepEqual(options, [
    { key: 'PageSize', label: 'Media Size', default: 'A4', choices: ['A4', 'Letter', 'Legal'] },
    {
      key: 'Duplex',
      label: '2-Sided Printing',
      default: 'None',
      choices: ['None', 'DuplexNoTumble', 'DuplexTumble'],
    },
    { key: 'ColorModel', label: 'Output Mode', default: 'RGB', choices: ['RGB', 'Gray'] },
  ]);
});

test('getPrinterOptions rejects when lpoptions reports only an error', async () => {
  // lpoptions exits 0 even when the queue or server is unreachable.
  const run = fakeRun({
    'lpoptions -p X -l': { stdout: '', stderr: 'lpoptions: Unable to get PPD file for X\n' },
  });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.getPrinterOptions('X'), {
    name: 'CupsError',
    message: 'lpoptions: Unable to get PPD file for X',
  });
});

test('getPrinterOptions rejects invalid printer name', async () => {
  const cups = createCups({ server: 'h:631', run: fakeRun({}) });
  await assert.rejects(cups.getPrinterOptions('bad name;rm'), InvalidInputError);
});

test('printPdf passes args and stdin, returns job id', async () => {
  const run = fakeRun({
    'lp -d HP_27 -n 2 -o Duplex=DuplexNoTumble -': 'request id is HP_27-14 (1 file(s))\n',
  });
  const cups = createCups({ server: 'h:631', run });
  const buf = Buffer.from('%PDF-1.7');
  const result = await cups.printPdf('HP_27', buf, { Duplex: 'DuplexNoTumble' }, 2);
  assert.deepEqual(result, { jobId: 'HP_27-14' });
  assert.equal(run.calls.length, 1);
  assert.equal(run.calls[0].cmd, 'lp');
  assert.deepEqual(run.calls[0].args, ['-d', 'HP_27', '-n', '2', '-o', 'Duplex=DuplexNoTumble', '-']);
  assert.equal(run.calls[0].opts.input, buf);
});

test('printPdf rejects non-whitelisted option key', async () => {
  const cups = createCups({ server: 'h:631', run: fakeRun({}) });
  await assert.rejects(
    cups.printPdf('HP_27', Buffer.from(''), { Resolution: '600dpi' }, 1),
    { name: 'InvalidInputError', message: 'invalid option' },
  );
});

test('printPdf rejects option value with bad characters', async () => {
  const cups = createCups({ server: 'h:631', run: fakeRun({}) });
  await assert.rejects(
    cups.printPdf('HP_27', Buffer.from(''), { Duplex: 'None x=y' }, 1),
    { name: 'InvalidInputError', message: 'invalid option' },
  );
});

test('printPdf rejects invalid copies', async () => {
  const cups = createCups({ server: 'h:631', run: fakeRun({}) });
  for (const copies of [0, 100, 1.5, '2']) {
    await assert.rejects(cups.printPdf('HP_27', Buffer.from(''), {}, copies), InvalidInputError);
  }
});

test('printPdf rejects invalid printer name', async () => {
  const cups = createCups({ server: 'h:631', run: fakeRun({}) });
  await assert.rejects(cups.printPdf('bad name', Buffer.from(''), {}, 1), InvalidInputError);
});

test('printPdf rejects when lp output has no job id', async () => {
  const run = fakeRun({ 'lp -d HP_27 -n 1 -': 'something odd\n' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.printPdf('HP_27', Buffer.from(''), {}, 1), CupsError);
});

test('runCommand pipes input to stdin and sets CUPS_SERVER', async () => {
  const script = "process.stdin.pipe(process.stdout); "
    + "process.stderr.write([process.env.CUPS_SERVER, process.env.LANG, process.env.LC_ALL].join(' '))";
  const result = await runCommand('h:631', process.execPath, ['-e', script], { input: Buffer.from('hello') });
  assert.equal(result.stdout, 'hello');
  assert.equal(result.stderr, 'h:631 C C');
});

test('runCommand rejects with stderr on non-zero exit', async () => {
  const script = "process.stderr.write('boom\\n'); process.exit(3)";
  await assert.rejects(runCommand('h:631', process.execPath, ['-e', script]), {
    name: 'CupsError',
    message: 'boom',
  });
});

test('runCommand kills a hung child even if it ignores SIGTERM', { timeout: 5000 }, async () => {
  const script = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
  const started = Date.now();
  await assert.rejects(
    runCommand('h:631', process.execPath, ['-e', script], { timeoutMs: 200 }),
    (err) => err instanceof CupsError && /SIGKILL/.test(err.message),
  );
  assert.ok(Date.now() - started < 5000);
});

test('runCommand rejects with spawn error when binary is missing', async () => {
  await assert.rejects(runCommand('h:631', 'definitely-not-a-real-binary', []), (err) => {
    assert.ok(err instanceof CupsError);
    assert.match(err.message, /ENOENT/);
    return true;
  });
});

test('renamePrinter sets the CUPS description', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': 'Office\n',
    'lpadmin -p Office -D Brother laser': '',
  });
  const cups = createCups({ server: 'h:631', run });
  await cups.renamePrinter('Office', '  Brother laser  ');
  assert.deepEqual(run.calls.at(-1).args, ['-p', 'Office', '-D', 'Brother laser']);
});

test('renamePrinter with an empty label resets to the queue name', async () => {
  const run = fakeRun({
    'lpstat -r': 'scheduler is running\n',
    'lpstat -e': 'Office\n',
    'lpadmin -p Office -D Office': '',
  });
  const cups = createCups({ server: 'h:631', run });
  await cups.renamePrinter('Office', '   ');
  assert.deepEqual(run.calls.at(-1).args, ['-p', 'Office', '-D', 'Office']);
});

test('renamePrinter refuses unknown queues, so lpadmin never creates one', async () => {
  const run = fakeRun({ 'lpstat -r': 'scheduler is running\n', 'lpstat -e': 'Office\n' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.renamePrinter('Ghost', 'x'), InvalidInputError);
  assert.equal(run.calls.length, 2);
});

test('renamePrinter rejects bad labels', async () => {
  const run = fakeRun({ 'lpstat -r': 'scheduler is running\n', 'lpstat -e': 'Office\n' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.renamePrinter('Office', 'a\nb'), InvalidInputError);
  await assert.rejects(cups.renamePrinter('Office', 'x'.repeat(128)), InvalidInputError);
  await assert.rejects(cups.renamePrinter('Office', 42), InvalidInputError);
  assert.equal(run.calls.length, 0);
});

test('printerExists checks the CUPS queue list', async () => {
  const run = fakeRun({ 'lpstat -r': 'scheduler is running\n', 'lpstat -e': 'Office\n' });
  const cups = createCups({ server: 'h:631', run });
  assert.equal(await cups.printerExists('Office'), true);
  assert.equal(await cups.printerExists('Ghost'), false);
});

test('printerExists rejects when scheduler is not running', async () => {
  const run = fakeRun({ 'lpstat -r': 'scheduler is not running\n', 'lpstat -e': '' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.printerExists('Office'), CupsError);
});

test('mapJobState maps every IPP job state, named and numeric', () => {
  const rows = [
    ['pending', 3, 'queued'],
    ['pending-held', 4, 'queued'],
    ['processing', 5, 'printing'],
    ['processing-stopped', 6, 'failed'],
    ['canceled', 7, 'canceled'],
    ['aborted', 8, 'failed'],
    ['completed', 9, 'done'],
  ];
  for (const [name, number, expected] of rows) {
    assert.equal(mapJobState(name, [], '').state, expected, name);
    assert.equal(mapJobState(number, [], '').state, expected, String(number));
    assert.equal(mapJobState(String(number), [], '').state, expected, `'${number}'`);
  }
});

test('mapJobState prefers the printer message, then shows reasons', () => {
  assert.deepEqual(
    mapJobState('processing-stopped', ['media-empty'], 'Out of paper'),
    { state: 'failed', message: 'Out of paper', pagesDone: null },
  );
  assert.deepEqual(
    mapJobState('aborted', ['none', 'document-format-error', 'job-incoming'], ''),
    { state: 'failed', message: 'document-format-error, job-incoming', pagesDone: null },
  );
  assert.deepEqual(
    mapJobState('completed', ['job-completed-successfully'], ''),
    { state: 'done', message: '', pagesDone: null },
  );
});

test('parseJobStates reads ipptool CSV', () => {
  const csv = [
    'job-id,job-state,job-state-reasons,job-printer-state-message,job-printer-uri',
    '1,completed,job-completed-successfully,,ipp://localhost:631/printers/ProbePDF',
    '12,processing-stopped,"media-empty,media-needed","Out of paper, tray 1",ipp://localhost:631/printers/Office',
    '',
  ].join('\n');
  const states = parseJobStates(csv);
  assert.deepEqual([...states.entries()], [
    ['ProbePDF-1', { state: 'done', message: '', pagesDone: null }],
    ['Office-12', { state: 'failed', message: 'Out of paper, tray 1', pagesDone: null }],
  ]);
});

test('parseJobStates reads pages done, or null when the column is empty or missing', () => {
  const csv = [
    'job-id,job-state,job-state-reasons,job-printer-state-message,job-printer-uri,job-impressions-completed',
    '1,processing,none,,ipp://localhost:631/printers/Office,3',
    '2,pending,none,,ipp://localhost:631/printers/Office,',
    '',
  ].join('\n');
  const states = parseJobStates(csv);
  assert.equal(states.get('Office-1').pagesDone, 3);
  assert.equal(states.get('Office-2').pagesDone, null);

  const noColumn = [
    'job-id,job-state,job-state-reasons,job-printer-state-message,job-printer-uri',
    '5,processing,none,,ipp://localhost:631/printers/Office',
  ].join('\n');
  assert.equal(parseJobStates(noColumn).get('Office-5').pagesDone, null);
});

test('parseJobStates returns an empty map for header-only output', () => {
  const csv = 'job-id,job-state,job-state-reasons,job-printer-state-message,job-printer-uri\n';
  assert.equal(parseJobStates(csv).size, 0);
  assert.equal(parseJobStates('').size, 0);
});

test('getJobStates calls ipptool against the server root', async () => {
  const testFile = fileURLToPath(new URL('../src/get-jobs.test', import.meta.url));
  const run = fakeRun({
    [`ipptool -c ipp://h:631/ ${testFile}`]: [
      'job-id,job-state,job-state-reasons,job-printer-state-message,job-printer-uri',
      '7,pending,none,,ipp://h:631/printers/Office',
      '',
    ].join('\n'),
  });
  const cups = createCups({ server: 'h:631', run });
  const states = await cups.getJobStates();
  assert.deepEqual(states.get('Office-7'), { state: 'queued', message: '', pagesDone: null });
});

test('getJobStates rejects with CupsError when ipptool fails', async () => {
  const testFile = fileURLToPath(new URL('../src/get-jobs.test', import.meta.url));
  const run = fakeRun({ [`ipptool -c ipp://h:631/ ${testFile}`]: new CupsError('connection refused') });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(cups.getJobStates(), CupsError);
});

const GET_PRINTER_TEST_FILE = fileURLToPath(new URL('../src/get-printer.test', import.meta.url));
const probeKey = (uri) => `ipptool -T 5 -c ${uri} ${GET_PRINTER_TEST_FILE}`;
const PROBE_OUTPUT = 'printer-make-and-model,printer-name\n"Brother HL-L2350DW series",Brother\n';
const SCHEDULER = { 'lpstat -r': 'scheduler is running\n' };

test('probePrinter returns uri, model and suggested name from the first path', async () => {
  const run = fakeRun({ [probeKey('ipp://192.168.0.27/ipp/print')]: PROBE_OUTPUT });
  const cups = createCups({ server: 'h:631', run });
  assert.deepEqual(await cups.probePrinter('192.168.0.27'), {
    uri: 'ipp://192.168.0.27/ipp/print',
    model: 'Brother HL-L2350DW series',
    suggestedName: 'Brother_HL-L2350DW_series',
  });
});

test('probePrinter bounds each ipptool run with a kill timeout', async () => {
  const run = fakeRun({ [probeKey('ipp://h/ipp/print')]: PROBE_OUTPUT });
  await createCups({ server: 'h:631', run }).probePrinter('h');
  assert.equal(run.calls[0].opts.timeoutMs, 8000);
});

test('probePrinter falls back to /ipp/ and keeps the port', async () => {
  const run = fakeRun({
    [probeKey('ipp://p.lan:632/ipp/print')]: new CupsError('no route'),
    [probeKey('ipp://p.lan:632/ipp/')]: PROBE_OUTPUT,
  });
  const cups = createCups({ server: 'h:631', run });
  assert.equal((await cups.probePrinter('p.lan:632')).uri, 'ipp://p.lan:632/ipp/');
});

test('probePrinter reports an unreachable printer when both paths fail', async () => {
  const run = fakeRun({
    [probeKey('ipp://10.0.0.9/ipp/print')]: new CupsError('timeout'),
    [probeKey('ipp://10.0.0.9/ipp/')]: new CupsError('timeout'),
  });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(
    cups.probePrinter('10.0.0.9'),
    (err) => err instanceof CupsError && err.message === 'Cannot reach a printer at 10.0.0.9',
  );
});

test('probePrinter caps the suggested name at 40 characters', async () => {
  const model = 'A'.repeat(60);
  const run = fakeRun({
    [probeKey('ipp://h/ipp/print')]: `printer-make-and-model,printer-name\n${model},x\n`,
  });
  const cups = createCups({ server: 'h:631', run });
  assert.equal((await cups.probePrinter('h')).suggestedName, 'A'.repeat(40));
});

test('probePrinter rejects hostile addresses without running anything', async () => {
  const run = fakeRun({});
  const cups = createCups({ server: 'h:631', run });
  for (const address of ['a b', 'x;rm -rf', 'host/../x', 'http://h', '', 'h:123456', undefined]) {
    await assert.rejects(cups.probePrinter(address), InvalidInputError);
  }
  assert.equal(run.calls.length, 0);
});

test('addPrinter creates a driverless queue after checking the name is free', async () => {
  const run = fakeRun({
    ...SCHEDULER,
    'lpstat -e': 'Office\n',
    'lpadmin -p Brother -E -v ipp://192.168.0.27/ipp/print -m everywhere': '',
  });
  const cups = createCups({ server: 'h:631', run });
  await cups.addPrinter('Brother', 'ipp://192.168.0.27/ipp/print');
  assert.deepEqual(run.calls.map((call) => call.cmd), ['lpstat', 'lpstat', 'lpadmin']);
});

test('addPrinter rejects an existing name and a bad name', async () => {
  const run = fakeRun({ ...SCHEDULER, 'lpstat -e': 'Brother\n' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(
    cups.addPrinter('Brother', 'ipp://h/ipp/print'),
    (err) => err instanceof InvalidInputError && err.message === 'printer exists: Brother',
  );
  await assert.rejects(cups.addPrinter('bad name', 'ipp://h/ipp/print'), InvalidInputError);
  assert.ok(run.calls.every((call) => call.cmd !== 'lpadmin'));
});

test('addPrinter rejects other uris', async () => {
  const run = fakeRun({
    ...SCHEDULER,
    'lpstat -e': '',
  });
  const cups = createCups({ server: 'h:631', run });
  for (const uri of [
    'file:///etc/passwd',
    'http://h/ipp/print',
    'ipp://h/other',
    'ipp://h;x/ipp/print',
    undefined,
  ]) {
    await assert.rejects(cups.addPrinter('Pr', uri), InvalidInputError);
  }
  assert.ok(run.calls.every((call) => call.cmd !== 'lpadmin'));
});

test('removePrinter deletes the queue', async () => {
  const run = fakeRun({ ...SCHEDULER, 'lpstat -e': 'Office\n', 'lpadmin -x Office': '' });
  const cups = createCups({ server: 'h:631', run });
  await cups.removePrinter('Office');
  assert.deepEqual(run.calls.at(-1), { cmd: 'lpadmin', args: ['-x', 'Office'], opts: {} });
});

test('removePrinter rejects an unknown printer', async () => {
  const run = fakeRun({ ...SCHEDULER, 'lpstat -e': 'Office\n' });
  const cups = createCups({ server: 'h:631', run });
  await assert.rejects(
    cups.removePrinter('Gone'),
    (err) => err instanceof InvalidInputError && err.message === 'unknown printer: Gone',
  );
});

const SUPPLIES_HEADER = 'marker-names,marker-levels,marker-colors,marker-types,marker-low-levels';

test('parseSupplies reads a laser printer with one toner', () => {
  const csv = `${SUPPLIES_HEADER}\n"Black Toner Cartridge",60,#000000,toner,"10"\n`;
  assert.deepEqual(parseSupplies(csv), [
    { name: 'Black Toner Cartridge', type: 'toner', color: '#000000', level: 60, low: false },
  ]);
});

test('parseSupplies reads a four colour inkjet', () => {
  const csv = `${SUPPLIES_HEADER}\n"Black,Cyan,Magenta,Yellow","80,50,5,100","#000000,#00FFFF,#FF00FF,#FFFF00","ink-cartridge,ink-cartridge,ink-cartridge,ink-cartridge","10,10,10,10"\n`;
  const supplies = parseSupplies(csv);
  assert.deepEqual(supplies.map((s) => [s.name, s.level, s.color, s.low]), [
    ['Black', 80, '#000000', false],
    ['Cyan', 50, '#00FFFF', false],
    ['Magenta', 5, '#FF00FF', true],
    ['Yellow', 100, '#FFFF00', false],
  ]);
});

test('parseSupplies drops unknown levels and non-toner types', () => {
  const csv = `${SUPPLIES_HEADER}\n"A,B,C,D,E","-1,-2,-3,50,70","#000000,#000000,#000000,#000000,#000000","toner,toner,toner,waste-toner,toner","10,10,10,10,10"\n`;
  assert.deepEqual(parseSupplies(csv).map((s) => s.name), ['E']);
});

test('parseSupplies low flag uses the reported low level, else 10', () => {
  const withLow = `${SUPPLIES_HEADER}\nX,20,#000000,toner,25\n`;
  assert.equal(parseSupplies(withLow)[0].low, true);
  const noLow = `${SUPPLIES_HEADER}\nX,10,#000000,toner,\nY,11,#000000,toner,\n`;
  assert.equal(parseSupplies(noLow)[0].low, true);
  const noLowAbove = `${SUPPLIES_HEADER}\nY,11,#000000,toner,\n`;
  assert.equal(parseSupplies(noLowAbove)[0].low, false);
});

test('parseSupplies tolerates missing and malformed values', () => {
  assert.deepEqual(parseSupplies(''), []);
  assert.deepEqual(parseSupplies(`${SUPPLIES_HEADER}\n`), []);
  assert.deepEqual(parseSupplies('marker-names\n"X"\n'), []);
  assert.deepEqual(parseSupplies(`${SUPPLIES_HEADER}\nX,abc,red,toner,zz\n`), []);
  assert.deepEqual(parseSupplies(`${SUPPLIES_HEADER}\nY,150,#000000,toner,\n`), []);
  assert.deepEqual(parseSupplies(`${SUPPLIES_HEADER}\nZ,40,red,toner,\n`), [
    { name: 'Z', type: 'toner', color: null, level: 40, low: false },
  ]);
});

const QUEUE_URI = 'ipp://h:631/printers/office';
const SUPPLIES_CSV = `${SUPPLIES_HEADER}\nBlack,60,#000000,toner,10\n`;

function suppliesRun(uriResults) {
  const asked = [];
  async function run(cmd, args) {
    if (cmd === 'lpstat' && args[0] === '-r') return { stdout: 'scheduler is running\n', stderr: '' };
    if (cmd === 'lpstat' && args[0] === '-e') return { stdout: 'office\n', stderr: '' };
    if (cmd === 'lpstat' && args[0] === '-v') {
      return { stdout: 'device for office: ipp://10.0.0.5/ipp/print\n', stderr: '' };
    }
    assert.equal(cmd, 'ipptool');
    const uri = args[args.indexOf('-c') + 1];
    asked.push(uri);
    return { stdout: uriResults[uri] ?? `${SUPPLIES_HEADER}\n`, stderr: '' };
  }
  return { run, asked };
}

test('getSupplies reads the queue first', async () => {
  const { run, asked } = suppliesRun({ [QUEUE_URI]: SUPPLIES_CSV });
  const cups = createCups({ server: 'h:631', run });
  assert.equal((await cups.getSupplies('office'))[0].level, 60);
  assert.deepEqual(asked, [QUEUE_URI]);
});

test('getSupplies falls back to the printer when the queue knows nothing', async () => {
  const { run, asked } = suppliesRun({ 'ipp://10.0.0.5/ipp/print': SUPPLIES_CSV });
  const cups = createCups({ server: 'h:631', run });
  assert.equal((await cups.getSupplies('office'))[0].level, 60);
  assert.deepEqual(asked, [QUEUE_URI, 'ipp://10.0.0.5/ipp/print']);
});

test('getSupplies rejects invalid and unknown queues', async () => {
  const cups = createCups({ server: 'h:631', run: suppliesRun({}).run });
  await assert.rejects(cups.getSupplies('nope'), InvalidInputError);
  await assert.rejects(cups.getSupplies('bad/name'), InvalidInputError);
});
