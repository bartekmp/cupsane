# Add-printer wizard and print job progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add and remove printers from the UI, and show per-job print progress in a strip that survives until dismissed.

**Architecture:** Backend: `cups.js` gets probe/add/remove/USB-list functions plus pages-done in job states; `routes.js` exposes them and returns job names from `/api/print`. Frontend: a pure `job-tracker.js` (localStorage list of this browser's jobs, state mapping) behind a DOM module `jobs.js` (strip, badge, polling); a wizard `<dialog>` in `printers-wizard.js`.

**Tech Stack:** Node 26 ESM, Fastify 5, CUPS CLI (`lpadmin`, `lpinfo`, `ipptool`), vanilla ES modules, beercss, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-16-add-printer-and-job-progress-design.md`

## Global Constraints

- Queues are driverless: `lpadmin -p <name> -E -v <uri> -m everywhere`.
- Probe path `/ipp/print`, fall back to `/ipp/`.
- Printer names validated by the existing `PRINTER_NAME_PATTERN` (`/^[A-Za-z0-9._@-]+$/`).
- Errors use the existing `{ code, message }` shape (`CupsError` → 502 `cups_error`, `InvalidInputError` → 400 `invalid_request`).
- No fake percentage: the bar is determinate only when CUPS reports `job-impressions-completed`.
- Dismissal is per browser (localStorage); no server-side dismissal.
- UI strings in `public/i18n/en.json` and `pl.json` (the i18n test requires identical key sets).
- Never run `lp`/`lpadmin` against the user's real printer or NAS; use fakes (`createCups({ run })`) in tests.
- One-line commit messages, one area per commit, no attribution lines.

## Review Focus

- Address input with shell/URI tricks (`a b`, `x;rm`, `host/../x`, `http://…`, empty) is rejected before any command runs.
- Adding a name that already exists must fail, not silently reconfigure that queue (`lpadmin -p` overwrites).
- Removing the printer currently selected leaves the UI with the next printer or the "no printers" state.
- A tracked job CUPS no longer lists (`archived`) shows as done, not as a spinner forever.
- A corrupt or oversized localStorage value must not break the page.

---

### Task 1: Verify CUPS allows queue creation without a password (spike)

**Files:**
- Modify (only if the check fails): `print/cupsd.conf`

- [ ] **Step 1:** Start a local print container: `docker run -d --name cupsane-spike -p 6631:631 cupsane-print:latest`. Run with the webapp image's tools, from the host: `CUPS_SERVER=localhost:6631 lpadmin -p Spike -E -v ipp://192.0.2.1/ipp/print -m everywhere`, then `lpstat -e`, then `lpadmin -x Spike`.
- [ ] **Step 2:** Expected: no password prompt or auth error, `Spike` listed, then gone. If it fails with an authorization error, add a `<Limit CUPS-Add-Modify-Printer CUPS-Delete-Printer>` block with `Order allow,deny` / `Allow from all` and no `AuthType` to `<Location /admin>` in `print/cupsd.conf`, rebuild and rerun.
- [ ] **Step 3:** `docker rm -f cupsane-spike`. Commit only if `cupsd.conf` changed: `git commit -m "fix(print): allow queue creation from the webapp"`.

### Task 2: Job reply carries names; status carries pages done

**Files:**
- Modify: `webapp/src/get-jobs.test` (the ipptool file), `webapp/src/cups.js` (`mapJobState`, `parseJobStates`), `webapp/src/routes.js` (`printReply`, `/api/history/status`)
- Test: `webapp/test/cups.test.js`, `webapp/test/routes.test.js`

**Interfaces:**
- Produces: `parseJobStates(csv)` values become `{ state, message, pagesDone: number | null }`; `POST /api/print` reply becomes `{ jobIds, jobs: [{ jobId, name, pageCount }], historyId }` (`jobIds` kept).

- [ ] **Step 1: Write failing tests.** In `cups.test.js`: a CSV with a `job-impressions-completed` column of `3` yields `pagesDone: 3`; an empty or missing column yields `pagesDone: null`. In `routes.test.js`: a print of two files unmerged returns `jobs` with `name` equal to the file name and `pageCount` equal to the job's page count.
- [ ] **Step 2:** Run `npm test -- test/cups.test.js test/routes.test.js`; expect the new tests to fail.
- [ ] **Step 3:** Add `job-impressions-completed` to `requested-attributes` and a `DISPLAY` line in `get-jobs.test`; read it in `parseJobStates` (`Number` when it is a non-negative integer string, else `null`). In `printReply`, add `jobs` from `accepted` (`name` is the job's file names joined with `, `).
- [ ] **Step 4:** Run the full `npm test`; expect all pass.
- [ ] **Step 5:** `git commit -m "feat: job names in the print reply, pages done in job status"`.

### Task 3: `job-tracker.js` (pure logic)

**Files:**
- Create: `webapp/public/job-tracker.js`
- Test: `webapp/test/job-tracker.test.js`

**Interfaces:**
- Produces:
  - `loadTracked(storage): Tracked[]` where `Tracked = { jobId: string, name: string, pageCount: number }`; invalid JSON, non-array or malformed items give `[]` / are dropped.
  - `saveTracked(storage, list): void`; keeps the newest `MAX_TRACKED = 30`.
  - `trackJobs(list, jobs): Tracked[]` appends jobs not already present.
  - `dismissJob(list, jobId): Tracked[]`.
  - `describeJob(tracked, status): { state: 'queued'|'printing'|'done'|'failed'|'canceled', pagesDone: number|null, total: number, message: string, active: boolean }`; `status` undefined or `state: 'archived'` gives `done`; `active` is true for `queued` and `printing`.
  - `activeCount(list, statuses): number`.
  - `STORAGE_KEY = 'cupsane.jobs'`.

- [ ] **Step 1: Write failing tests** for each function above: corrupt JSON and wrong shapes in `loadTracked`; cap of 30 keeps the newest; `trackJobs` does not duplicate; `describeJob` for undefined status, `archived`, `printing` with `pagesDone` 2 of `pageCount` 5; `activeCount` counts only queued and printing. Use a plain object with `getItem`/`setItem` as `storage`.
- [ ] **Step 2:** `npm test -- test/job-tracker.test.js` fails (module missing).
- [ ] **Step 3:** Implement the functions in `public/job-tracker.js` (no DOM, no globals).
- [ ] **Step 4:** Tests pass.
- [ ] **Step 5:** `git commit -m "feat: job tracker for the progress strip"`.

### Task 4: Jobs strip, badge and wiring

**Files:**
- Create: `webapp/public/jobs.js`
- Modify: `webapp/public/index.html` (strip element above the Preview in the print layout; badge span inside the Print switch button), `webapp/public/style.css`, `webapp/public/app.js` (init, track after print), `webapp/public/api.js` (`print` already returns the reply; add `getHistoryStatus` if missing), `webapp/public/i18n/en.json`, `webapp/public/i18n/pl.json`

**Interfaces:**
- Consumes: Task 3 functions; `api.print` reply `jobs`; `GET /api/history/status` (`{ [jobId]: { state, message, pagesDone } }`).
- Produces: `initJobs({ showError })`, `trackPrintedJobs(jobs)`.

- [ ] **Step 1:** Implement `jobs.js`: keeps the tracked list in localStorage; `trackPrintedJobs(jobs)` adds and starts polling; polling every 2 s while any tracked job is active (and once on load if the list is non-empty), stopping when none is active; renders one card per tracked job (name, state label, `<progress>` determinate with `pagesDone`/`pageCount` when `pagesDone !== null` and `state === 'printing'`, otherwise indeterminate for `queued`/`printing`, full for `done`; error text from `message` for `failed`); done/failed/canceled cards have a ✕ that calls `dismissJob`; strip hidden when empty; badge on the Print switch shows `activeCount` when above 0 and is hidden otherwise. A failed status request keeps the last render and retries on the next tick.
- [ ] **Step 2:** Wire in `app.js`: `initJobs` at start; in `print()` pass `reply.jobs` to `trackPrintedJobs` (replace the snackbar-only feedback; keep the snackbar for `historyError`).
- [ ] **Step 3:** i18n keys `jobs.title`, `jobs.queued`, `jobs.printing`, `jobs.done`, `jobs.failed`, `jobs.canceled`, `jobs.dismiss` in EN and PL.
- [ ] **Step 4: Verify in the browser** (Playwright, fake `cups` is not available, so serve with a stub that returns scripted statuses via a small test server or by intercepting `/api/history/status` and `/api/print`): after Print the strip shows a card; state moves queued → printing (determinate) → done; ✕ removes it and a reload keeps it removed; with Scan view open the Print switch shows the badge while a job is active; strip hidden when empty. `npm test` passes (including the i18n key test).
- [ ] **Step 5:** `git commit -m "feat: print job progress strip"`.

### Task 5: `cups.js` probe, add, remove, USB list

**Files:**
- Modify: `webapp/src/cups.js`; Create: `webapp/src/get-printer.test` (ipptool file)
- Test: `webapp/test/cups.test.js`

**Interfaces:**
- Produces on `createCups`:
  - `probePrinter(address: string): Promise<{ uri: string, model: string, suggestedName: string }>`; `address` is `host` or `host:port` (hostname/IPv4 only, `/^[A-Za-z0-9.-]+(:\d{1,5})?$/`), else `InvalidInputError('invalid address')`. Tries `ipp://<address>/ipp/print`, then `/ipp/`; if both fail, `CupsError('Cannot reach a printer at <address>')`.
  - `addPrinter(name: string, uri: string): Promise<void>`; `InvalidInputError` for a bad name, an existing name (`unknown`-style message `printer exists: <name>`), or a `uri` that is neither `ipp://<valid address>/ipp/print`, `…/ipp/`, nor one of the `usb://` URIs from `listUsbPrinters()`.
  - `removePrinter(name: string): Promise<void>`; `InvalidInputError('unknown printer: <name>')` when absent.
  - `listUsbPrinters(): Promise<{ uri: string, label: string }[]>` from `lpinfo -v` lines `direct usb://…` (label: the URI path decoded, e.g. `HP/Deskjet 3510`).
- `suggestedName` is the model with non-pattern characters replaced by `_`, runs collapsed, max 40 chars.

- [ ] **Step 1: Write failing tests** with `fakeRun`: probe success on the first path; fallback to `/ipp/`; both fail gives the `Cannot reach` error; hostile addresses (`a b`, `x;rm -rf`, `host/../x`, `http://h`, empty) never call `run`; `addPrinter` builds exactly `lpadmin -p Brother -E -v ipp://192.168.0.27/ipp/print -m everywhere` and checks existence first (`lpstat -r`, `lpstat -e`); existing name rejected; arbitrary `file:///etc/passwd` and unlisted `usb://` URIs rejected; `removePrinter` runs `lpadmin -x <name>` and rejects unknown; `listUsbPrinters` parses sample `lpinfo -v` output and ignores non-USB lines.
- [ ] **Step 2:** Run `npm test -- test/cups.test.js`; new tests fail.
- [ ] **Step 3:** Implement. The probe uses `ipptool -c <uri> get-printer.test` (new test file requesting `printer-make-and-model,printer-name`), CSV parsed with the existing `parseCsvLine`.
- [ ] **Step 4:** Full `npm test` passes.
- [ ] **Step 5:** `git commit -m "feat: probe, add, remove and USB-list printers in cups"`.

### Task 6: Printer routes

**Files:**
- Modify: `webapp/src/routes.js`; `webapp/public/api.js` (`probePrinter`, `addPrinter`, `removePrinter`, `listUsbPrinters`)
- Test: `webapp/test/routes.test.js`

**Interfaces:**
- Produces: `POST /api/printers/probe` `{ address }` → 200 `{ uri, model, suggestedName }`; `POST /api/printers` `{ name, uri }` → 201 `{ name }`; `DELETE /api/printers/:name` → 204; `GET /api/printers/usb` → `[{ uri, label }]`. Register `/api/printers/usb` and `/probe` so they are not shadowed by `/:name` routes.

- [ ] **Step 1: Write failing route tests** against a fake `cups`: each route calls the matching function and returns the shape above; `InvalidInputError` → 400 `invalid_request`; `CupsError` → 502 `cups_error`; missing body fields → 400 from the schema.
- [ ] **Step 2:** Run; fail. **Step 3:** Implement routes with JSON schemas (`required`, `type: 'string'`) and the `api.js` wrappers. **Step 4:** Full `npm test` passes.
- [ ] **Step 5:** `git commit -m "feat: printer add, probe, remove and USB list API"`.

### Task 7: Wizard UI and Remove

**Files:**
- Create: `webapp/public/printer-wizard.js`
- Modify: `webapp/public/index.html` (`<dialog id="add-printer-dialog">`; "Add printer" button next to the printer select and in `#no-printers`; Remove button beside Rename), `webapp/public/style.css`, `webapp/public/app.js` (init, refresh printers after add/remove), `webapp/public/i18n/en.json`, `webapp/public/i18n/pl.json`

**Interfaces:**
- Consumes: Task 6 `api.*`; `confirmAction` from `confirm.js`.
- Produces: `initPrinterWizard({ showError, onChange })`, `openPrinterWizard()`; `onChange(selectName)` makes `app.js` reload the printer list and select `selectName`.

- [ ] **Step 1:** Dialog flow: address field + Find (shows a progress indicator; error text under the field on failure, in the user's language for known codes); on success show the detected model and a name field prefilled with `suggestedName`, Add button; a second section lists USB printers from `listUsbPrinters()` (hidden when empty), clicking one fills `uri` and the name. Closing on backdrop click works (existing dialog backdrop CSS).
- [ ] **Step 2:** Remove: button next to Rename, `confirmAction` with the printer label, then `api.removePrinter`; after removal `app.js` reloads printers (existing `pickPrinter` falls back to the first or to the "no printers" state).
- [ ] **Step 3:** i18n keys (`printer.add*`, `printer.remove*`, errors) in EN and PL.
- [ ] **Step 4: Verify in the browser** with a stubbed API (Playwright route interception): add by IP shows the model, Add creates and selects the printer; unreachable shows the error; USB entry flow; Remove confirms and falls back; PL strings render; `npm test` passes.
- [ ] **Step 5:** `git commit -m "feat: add-printer wizard and remove printer"`.

### Task 8: Docs and end-to-end check

**Files:**
- Modify: `README.md` (one line each: add printers from the UI; progress strip)

- [ ] **Step 1:** Against the Task 1 spike container (start it again) and a throwaway fake IPP target, run the real flow once with the built webapp image: probe a bogus address and see the "Cannot reach" error; add and remove a queue pointing at an unreachable address through the API (never the user's printer). `docker rm -f` the container.
- [ ] **Step 2:** `npm test` in `webapp`; README lines; `git commit -m "docs: printer wizard and job strip"`.
