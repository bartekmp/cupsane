# Print queue + history Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Files tab into a print queue that empties on Print, add a History tab (originals + print jobs, requester, CUPS status, download, print again, delete), and add per-image placement plus images per sheet.

**Architecture:** New server modules `history.js` (history store on `HISTORY_DIR`), `requester.js` (IP / reverse DNS / UA), CUPS job states via `ipptool`; `job.js` gains image placement and grid sheets; routes move printed queue files into history. UI adds a confirm dialog helper, image controls in the file list, and a `history.js` view.

**Tech Stack:** Node 26 ESM, Fastify 5, pdf-lib, sharp, `node --test`, beercss (MD3), cups-client + cups-ipp-utils (`ipptool`).

**Spec:** `docs/superpowers/specs/2026-12-05-print-queue-and-history-design.md`

## Global Constraints

- All code in `printweb/`. Run tests with `npm test` in `printweb/` (`node --test`). Existing tests must keep passing.
- Readability over slickness; small functions; comments only where the why is not obvious. Follow existing patterns (`createStore` mutex + atomic index write, `ERROR_MAP` in routes, `t()` i18n, `$()` DOM helper).
- Commit messages: short, one line, prefix `printweb:` (or `docs:` / `deploy:`), **no AI attribution lines of any kind** (no `Co-Authored-By`, no "Generated with").
- Every new UI string exists in both `public/i18n/en.json` and `public/i18n/pl.json` (enforced by `test/i18n.test.js`).
- Terminology: **original** = uploaded file in any supported format; **print job** = PDF sent to CUPS (always PDF; preview == print).
- History never expires automatically; `RETENTION_HOURS` sweep touches the queue only.
- Moving files into history copies (`fs.copyFile` / write), never `rename` (history may be on another filesystem, EXDEV).
- Image placement modes: `fit` (default), `fill`, `stretch`, `actual`, `width`; positions `center` (default), `top-left`; `widthMm` 10–1000; `actual` without DPI assumes 300 dpi.
- Images per sheet: 1 (default), 2, 4; gap between cells 5 mm.
- CUPS state mapping: pending/held → `queued`; processing → `printing`; completed → `done`; canceled → `canceled`; aborted/stopped → `failed`; job unknown to CUPS → `archived`.
- Error codes stay: `not_found` 404, `invalid_request` 400, `cups_error` 502, `internal` 500.

## Review Focus

1. Non-ASCII original names (e.g. `Faktura żółć.docx`) downloaded from history must keep their name: `Content-Disposition` uses RFC 5987 `filename*=UTF-8''…` plus an ASCII fallback — test in Task 6.
2. A queue file deleted on another device between building and moving the job must not fail the print or lose the history entry — `store.removeMany` ignores missing ids; test in Task 7.
3. Path tricks in history URLs (`/api/history/../x/files/0`, index `-1`, `99`) → 404, never a filesystem path built from raw input — test in Task 6.
4. CUPS with no job history (empty `ipptool` output, header only) → every job `archived`, no crash — test in Task 5.
5. Reprint after the printer was removed from CUPS → 400 `invalid_request`, no history entry written — test in Task 7.

---

### Task 1: Image metadata through convert and store

**Files:**
- Modify: `printweb/src/convert.js` (`toPdf`, `imageToPdf`)
- Modify: `printweb/src/store.js` (`add`, `update`, new `origPath` export, `removeMany`, `clear`)
- Modify: `printweb/src/routes.js` (POST /api/files passes `image`; PATCH schema)
- Test: `printweb/test/convert.test.js`, `printweb/test/store.test.js`, `printweb/test/routes.test.js`

**Interfaces:**
- Produces: `toPdf(buffer, filename) → { pdf, pageCount, image }` where `image` is `{ dpi: number|null }` for image inputs and `null` otherwise (`dpi` from sharp `metadata().density`, rounded; absent → `null`).
- Produces: queue entry fields `image: null | { dpi, placement: 'fit', position: 'center', widthMm: null }`.
- Produces: `store.add({ name, mime, size, pageCount, image }, original, pdf)`; `store.update(id, { selected, pages, placement, position, widthMm })` (image fields rejected with `InvalidImageSettingError` when the entry has `image === null`); `store.origPath(id)`; `store.removeMany(ids) → removedIds` (missing ids ignored); `store.clear() → void`.
- Produces: `PATCH /api/files/:id` accepts `placement` (enum of 5), `position` (enum of 2), `widthMm` (number 10–1000 or null).

- [ ] **Step 1: Failing tests**
  - convert: `toPdf of a PNG with density 300 returns image.dpi 300`; `toPdf of a PDF returns image null`; `toPdf of a JPEG without density returns image.dpi null` (use sharp to create fixtures in-test with `withMetadata({ density })`).
  - store: `add keeps image settings with defaults` → `entry.image` deep-equals `{ dpi: 300, placement: 'fit', position: 'center', widthMm: null }`; `update sets placement, position and widthMm on images`; `update rejects image settings on documents` (rejects `InvalidImageSettingError`); `removeMany removes listed entries and ignores unknown ids` (returns only removed ids, files deleted); `clear removes every entry and its files`.
  - routes: `PATCH placement on an image file` → 200 and body `image.placement === 'width'` with `widthMm: 100`; `PATCH placement on a document → 400 invalid_request`; `PATCH widthMm 5 → 400`.
- [ ] **Step 2: Run** `npm test` → the new tests FAIL.
- [ ] **Step 3: Implement.** Map `InvalidImageSettingError` → 400 `invalid_request` in `ERROR_MAP`.
- [ ] **Step 4: Run** `npm test` → all PASS.
- [ ] **Step 5: Commit** `printweb: keep image DPI and placement settings on queue files`

### Task 2: Image placement and images per sheet in the job PDF

**Files:**
- Modify: `printweb/src/job.js`
- Modify: `printweb/src/routes.js` (`jobSchema` layout gets `imagesPerSheet`; `selectedSources` passes `image`)
- Test: `printweb/test/job.test.js`

**Interfaces:**
- Consumes: queue entry `image` from Task 1.
- Produces: `export function placeImage(imgW, imgH, box, image) → { x, y, width, height, clip }` — `box = { x, y, width, height }` in points (PDF origin bottom-left), `image = { dpi, placement, position, widthMm }`; `clip` true when the drawn rect exceeds the box.
- Produces: `export function sheetCells(pageW, pageH, marginPt, count) → box[]` in reading order (top row first, left to right). `count` 1 → the margin box; 2 → the margin box split along its longer side; 4 → 2×2. 5 mm gap between cells.
- Produces: `buildJobPdf(sources, layout)` where `source = { pdf, pages, image }` and `layout.imagesPerSheet ∈ {1,2,4}` (default 1).

Placement math (image page size in points = pixel size, 1 px = 1 pt):
- `fit`: scale `min(bw/w, bh/h)`; `fill`: `max(...)`; `stretch`: width = bw, height = bh; `actual`: `w*72/dpi × h*72/dpi`, dpi `?? 300`; `width`: width = `widthMm * 72/25.4`, height keeps aspect.
- `center`: centered in box; `top-left`: `x = box.x`, `y = box.y + box.height - height`.
- When `clip`, wrap the draw in save state → rectangle(box) → clip → endPath → draw → restore (pdf-lib `pushOperators` with `pushGraphicsState`, `rectangle`, `clip`, `endPath`, `popGraphicsState`).

Sheet rules:
- Image sources ignore `layout.fit`; document pages behave as today.
- `imagesPerSheet === 1`: each image gets its own page; orientation as today (`auto` → landscape when the image is wider).
- `imagesPerSheet > 1`: consecutive images fill the cells of one page; a document source ends the run; `auto` orientation → portrait; explicit orientation respected.

- [ ] **Step 1: Failing tests**
  - `placeImage fit keeps aspect inside the box` (box 100×100, img 200×100 → width 100, height 50, y centered 25, clip false)
  - `placeImage fill covers the box and clips` (→ width 200, height 100, clip true)
  - `placeImage stretch fills the box` (→ 100×100)
  - `placeImage actual uses DPI and defaults to 300` (img 300×300 px, dpi 150 → 144×144 pt; dpi null → 72×72)
  - `placeImage width uses millimetres and keeps aspect` (widthMm 25.4, img 100×50 → 72×36)
  - `placeImage top-left anchors to the box top-left corner`
  - `sheetCells splits portrait A4 into two stacked cells with a 5 mm gap` (A4 595×842, margin 0: two boxes width 595, heights equal, total height + gap = 842, first box above second)
  - `sheetCells 4 gives a 2x2 grid in reading order`
  - `buildJobPdf puts four images on one page with imagesPerSheet 4` (4 image sources + layout → 1 page)
  - `buildJobPdf starts a new sheet after a document page` (img, doc(1 page), img with N=2 → 3 pages)
  - `buildJobPdf ignores fit for images` (image with `placement: 'actual'` and `layout.fit: true` → drawn size follows DPI; assert via `placeImage` call result or output page count + no throw — check by rendering size through a spy-free approach: compare against `placeImage` for the same inputs)
- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** in `job.js`; extend `jobSchema` layout with `imagesPerSheet: { type: 'integer', enum: [1, 2, 4], default: 1 }` and add it to `DEFAULT_LAYOUT`.
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `printweb: image placement modes and images per sheet`

### Task 3: History store

**Files:**
- Create: `printweb/src/history.js`
- Test: `printweb/test/history.test.js`

**Interfaces:**
- Consumes: `NotFoundError` from `store.js`.
- Produces: `createHistory(historyDir)` (sync, `mkdirSync`) → `{ add, list, get, originalPath, jobPath, remove, removeAll }`:
  - `add({ printer, requester, settings, files, jobs, reprintOf = null }) → entry` where `files[i] = { name, mime, size, pageCount, pages, image, sourcePath }` (copied from `sourcePath` to `<dir>/<entryId>/orig-<i>`; `sourcePath` not stored) and `jobs[i] = { cupsJobId, fileIndexes, pageCount, pdf: Buffer }` (written to `job-<i>.pdf`, stored `size = pdf.length`, `pdf` not stored).
  - Entry: `{ id, printedAt, printer, requester, settings, files, jobs, reprintOf }` (spec JSON shape).
  - `list() → { entries (newest first), totalBytes }` — `totalBytes` = sum of every file and job `size`.
  - `get(id) → entry` (throws `NotFoundError`); `originalPath(id, n)`, `jobPath(id, n)` → absolute path, throw `NotFoundError` for unknown id or index outside the entry's arrays (validated against the index, never against the filesystem).
  - `remove(id)` (throws `NotFoundError`), `removeAll()`.
- Writes go through a mutex + atomic `index.json` (temp + rename) like `store.js`. Files are written before the index; if writing files fails, the entry directory is removed and the error rethrown.

- [ ] **Step 1: Failing tests:** `add copies originals and writes job PDFs`; `list returns newest first with totalBytes`; `get / originalPath / jobPath reject unknown ids and out-of-range indexes with NotFoundError` (include `'../x'`, `-1`, `1.5`, `99`); `remove deletes the entry directory`; `removeAll empties history`; `add leaves no entry when a source file is missing` (sourcePath that does not exist → rejects, `list().entries` empty, no leftover directory); `index survives a new createHistory on the same dir`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `printweb: history store`

### Task 4: Requester description

**Files:**
- Create: `printweb/src/requester.js`
- Test: `printweb/test/requester.test.js`

**Interfaces:**
- Produces: `deviceFromUserAgent(ua) → string` — `"<OS> · <Browser>"`; OS ∈ Android, iOS, Windows, macOS, Linux; browser ∈ Edge, Firefox, Chrome, Safari (check order: Edge before Chrome, Chrome before Safari, Android before Linux, iPhone/iPad → iOS before macOS). Unknown part → `"Unknown"`; both unknown → `"Unknown"`.
- Produces: `describeRequester({ ip, userAgent }, { reverse = dns.promises.reverse, timeoutMs = 1000 } = {}) → Promise<{ ip, hostname, device }>` — strips `::ffff:` from IPv4-mapped IPs; `hostname` = first reverse name without a trailing dot, or `null` on error/timeout.

- [ ] **Step 1: Failing tests:** UA table (Android Chrome, iPhone Safari, Windows Edge, macOS Firefox, Linux Chrome, empty → "Unknown"); `describeRequester strips ::ffff:`; `describeRequester returns null hostname when reverse fails`; `describeRequester returns null hostname after the timeout` (fake reverse never resolves, `timeoutMs: 20`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `printweb: describe print requester from IP and user agent`

### Task 5: CUPS job states

**Files:**
- Create: `printweb/src/get-jobs.test` (ipptool test file)
- Modify: `printweb/src/cups.js` (new `getJobStates`, exported pure `parseJobStates`, `mapJobState`)
- Modify: `printweb/Dockerfile` (add `cups-ipp-utils` to the apt list)
- Test: `printweb/test/cups.test.js`

**Interfaces:**
- Produces: `mapJobState(state, reasons, message) → { state, message }` per the Global Constraints mapping; `state` accepts IPP enum names (`pending`, `pending-held`, `processing`, `processing-stopped`, `canceled`, `aborted`, `completed`) or numbers 3–9; `message` = printer state message, else reasons other than `none` / `job-completed-successfully` joined with `, `, else `''`.
- Produces: `parseJobStates(csv) → Map<cupsJobId, { state, message }>` where `cupsJobId = '<queue>-<job-id>'` (queue = last path segment of `job-printer-uri`), matching the ids `lp` returns (`Office-12`).
- Produces: `cups.getJobStates() → Map` — runs `ipptool -c ipp://<server>/ <get-jobs.test path>` (Get-Jobs, `which-jobs all`, DISPLAY `job-id`, `job-state`, `job-state-reasons`, `job-printer-state-message`, `job-printer-uri`); non-zero exit → `CupsError`. Callers treat ids missing from the map as `archived`.

- [ ] **Step 1: Failing tests:** `mapJobState` table (every row of the mapping, numeric and named, reasons → message, `job-completed-successfully` not shown); `parseJobStates reads ipptool CSV` (fixture with header + 2 rows incl. a quoted field with a comma); `parseJobStates returns an empty map for header-only output`; `getJobStates calls ipptool against the server root` (fakeRun key `ipptool -c ipp://h:631/ <path>`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Live check (controller runs it, not the implementer):** rebuild printweb, `docker compose exec printweb ipptool -c ipp://localhost:631/ /app/src/get-jobs.test` prints a CSV header (no print needed). Adjust the parser if the real column format differs.
- [ ] **Step 6: Commit** `printweb: read CUPS job states with ipptool`

### Task 6: Queue clear + history read/delete/download routes, config, wiring

**Files:**
- Modify: `printweb/src/config.js` (`historyDir: env.HISTORY_DIR ?? path.join(dataDir, 'history')`)
- Modify: `printweb/src/server.js` (create history, pass to `buildApp` deps)
- Modify: `printweb/src/routes.js`
- Test: `printweb/test/routes.test.js`, `printweb/test/config.test.js` if present (else add the config assertion to `server.test.js`)

**Interfaces:**
- Consumes: Task 1 `store.clear`; Task 3 history; Task 5 `cups.getJobStates`.
- Produces routes:
  - `DELETE /api/files` → 204 (queue cleared).
  - `GET /api/history` → `{ entries, totalBytes }`.
  - `GET /api/history/:id/files/:n` → original bytes, `content-type` = stored mime (fallback `application/octet-stream`), `content-disposition: attachment; filename="<ascii fallback>"; filename*=UTF-8''<percent-encoded name>`.
  - `GET /api/history/:id/jobs/:n` → PDF, filename `<YYYY-MM-DD_HH-mm>-<printer label sanitized>[-<n+1> when >1 job].pdf` (local time of the server).
  - `DELETE /api/history/:id` → 204; `DELETE /api/history` → 204.
  - `GET /api/history/status` → `{ [cupsJobId]: { state, message } }` for every job in history; ids missing from CUPS → `{ state: 'archived', message: '' }`; `CupsError` → 502 `cups_error`.
  - `:n` must match `^\d+$` (route schema `params`), else 404 `not_found`.
- `buildApp(config, { store, convert, cups, history, requester })` — `requester` defaults to `describeRequester` (injectable for tests).

- [ ] **Step 1: Failing tests:** `DELETE /api/files clears the queue`; `GET /api/history empty → entries [] totalBytes 0`; `download original keeps a Polish filename` (`Faktura żółć.docx` → header contains `filename*=UTF-8''Faktura%20%C5%BC%C3%B3%C5%82%C4%87.docx`); `download job returns the PDF`; `history download rejects bad ids and indexes` (`../x`, `-1`, `99`, `abc` → 404); `DELETE history entry and all`; `history status maps missing jobs to archived`; `history status returns 502 when CUPS fails`. Seed history in tests with `history.add(...)` directly.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `printweb: queue clear and history API`

### Task 7: Print moves files to history; Print again

**Files:**
- Modify: `printweb/src/routes.js` (`POST /api/print`, new `POST /api/history/:id/reprint`)
- Modify: `printweb/src/cups.js` only if a helper to check a queue exists is needed (reuse the `lpstat -e` check pattern from `renamePrinter`; expose `printerExists(name) → boolean`)
- Test: `printweb/test/routes.test.js`

**Interfaces:**
- Consumes: Tasks 1–6.
- `POST /api/print` response: `{ jobIds, historyId }`. Flow per spec "Print flow":
  1. Build and send jobs as today, recording for each accepted job `{ cupsJobId, sources (queue entries), pdf, pageCount }`.
  2. After the loop (or on the first CUPS failure), if any job was accepted: `history.add` one entry (printer `{ name, label }` from `cups.listPrinters()` lookup, falling back to `label = name`; requester from `requester({ ip: request.ip, userAgent })`; settings `{ copies, merge, layout, options }`; files = accepted queue entries in print order with `sourcePath = store.origPath(id)`; jobs with `fileIndexes`), then `store.removeMany(acceptedIds)`.
  3. If `history.add` throws: log it, keep the queue entries, respond 200 `{ jobIds, historyId: null, historyError: true }` (the job did print).
  4. On CUPS failure after some accepted jobs: history is still recorded for the accepted ones; response stays 502 `cups_error` with `jobIds` as today.
- `POST /api/history/:id/reprint` → `{ jobIds, historyId }`: 404 for unknown id; `cups.printerExists(entry.printer.name)` false → 400 `invalid_request`; sends each `jobPath` PDF with stored `copies` and `options`; new entry copies originals (`sourcePath = history.originalPath(id, i)`) and job PDFs, `reprintOf: id`, current requester. Partial failure: same rule as Print.

- [ ] **Step 1: Failing tests:** `print moves printed files to history and empties them from the queue` (unticked file stays in the queue; history entry has the requester device from a test UA, files in print order, 1 job with `fileIndexes [0,1]`); `print with merge off records one entry with two jobs`; `print keeps rejected files in the queue` (fake `printPdf` fails on 2nd job → 502, history has 1 job, failed file still queued); `print succeeds when a queue file was deleted meanwhile` (delete one selected file between `buildJobPdf` and the move by wrapping `cups.printPdf` to call `store.remove` → response 200, history entry exists); `print reports historyError when history cannot be written` (history.add throws → 200, `historyError: true`, files still queued); `reprint sends stored job PDFs with stored settings` (cups calls get same `options`/`copies`, new entry `reprintOf` set); `reprint of an unknown entry → 404`; `reprint to a removed printer → 400 and no new entry`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `printweb: move printed files to history and print again`

### Task 8: Deployment and docs

**Files:**
- Modify: `printweb/Dockerfile` (`mkdir /history && chown node:node /history`, `VOLUME /history`)
- Modify: `docker-compose.yml` (printweb: `HISTORY_DIR=/history`, volume `printweb-history:/history`, declare the named volume)
- Modify: `k8s/printweb.yaml` (env `HISTORY_DIR=/history`, volume + mount `/history`, hostPath `/opt/printweb-history`, commented NFS example)
- Modify: `README.md` (printweb environment table: `HISTORY_DIR`; how to put history on a NAS: bind/NFS mount, owner uid 1000; k8s reverse-DNS caveat; history never expires)

- [ ] **Step 1:** Edit files. **Step 2:** `docker compose config -q` exits 0; `docker build --target test printweb` passes.
- [ ] **Step 3: Commit** `deploy: history volume for printweb`

### Task 9: UI — confirm dialog, Clear all, image controls, images per sheet

**Files:**
- Create: `printweb/public/confirm.js`
- Modify: `printweb/public/index.html`, `printweb/public/app.js`, `printweb/public/api.js`, `printweb/public/style.css`, `printweb/public/settings.js`, `printweb/public/i18n/en.json`, `printweb/public/i18n/pl.json`
- Test: `printweb/test/settings.test.js`

**Interfaces:**
- Produces: `confirmAction({ title, text, confirmLabel }) → Promise<boolean>` (one shared `<dialog id="confirm-dialog">`, MD3 style like the rename dialog).
- Produces (api.js): `clearFiles()`, `patchFile(id, { placement | position | widthMm })` (existing), and for Task 10: `listHistory()`, `historyStatus()`, `deleteHistoryEntry(id)`, `clearHistory()`, `reprint(id)`, `historyFileUrl(id, n)`, `historyJobUrl(id, n)`.
- `restoreLayout(saved)` also returns `imagesPerSheet` (1|2|4, invalid → 1); remembered per printer with the other layout settings.
- `buildJob()` layout includes `imagesPerSheet`.

UI behaviour:
- Files panel: "Clear all" (text button with `delete_sweep` icon) visible when the queue is non-empty → confirm → `clearFiles()` → refresh.
- Image file items: range field hidden; instead a "Placement" select (5 modes), "Position" select (center / top-left), and a "Width (mm)" number input shown only for `width` (10–1000, default 100 when switching to `width`). Changes PATCH the file (use `trackPatch`) and refresh the preview.
- Settings: "Images per sheet" select (1 / 2 / 4); when merge is off and value > 1, a helper line says each image prints on its own sheet.
- After Print: show "Printed — moved to History" snackbar (or a warning when `historyError`), refresh the queue.

- [ ] **Step 1: Failing tests:** settings `restoreLayout keeps imagesPerSheet and rejects invalid values` (3 → 1, 4 → 4). i18n tests cover new keys.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `printweb: clear queue, image placement and images per sheet in the UI`

### Task 10: UI — History view

**Files:**
- Create: `printweb/public/history.js`, `printweb/public/format.js`
- Modify: `printweb/public/index.html`, `printweb/public/app.js`, `printweb/public/style.css`, i18n files
- Test: `printweb/test/format.test.js`

**Interfaces:**
- Consumes: api functions from Task 9, `confirmAction`, `t`.
- Produces: `format.js` → `formatBytes(n) → string` (`0 B`, `512 B`, `1.5 KB`, `4.2 MB`, `1.1 GB`; 1 KB = 1024 B; one decimal above 1 KB, trailing `.0` dropped) and `formatStatus(state) → i18n key` (`history.status.<state>`).
- Produces: `history.js` → `initHistory({ showError, showSnackbar })`, `showHistory()`, `hideHistory()`.

UI behaviour:
- Phone: 4th tab "History" (`history` icon). Desktop (≥900 px): a segmented `Print | History` switch in the top bar; History replaces the 3 columns with one full-width panel. The Print button is hidden in History.
- Header: total size (`formatBytes(totalBytes)`) + "Remove all" (confirm).
- Card per entry (newest first): local date/time, printer label, `requester.hostname ?? requester.ip` + `requester.device`, settings summary (copies, two-sided, colour, paper, images per sheet when > 1), "reprint of" note when `reprintOf`.
  - Print jobs: one row each with a status chip (`queued`/`printing`/`done`/`canceled`/`failed`/`archived`, failed shows `message`) and a download link (`historyJobUrl`).
  - Originals: name, size, download link (`historyFileUrl`, `download` attribute).
  - Actions: "Print again" (confirm naming printer label and copies) → `reprint(id)` → snackbar + reload; delete (confirm).
- Status polling every 10 s while History is visible; stops when hidden; status errors show the list without chips.
- Empty state text when there is no history.

- [ ] **Step 1: Failing tests:** `formatBytes` table; `formatStatus` returns existing i18n keys for all 6 states (check against `en.json`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `printweb: history view with status, downloads and print again`

---

## Final verification (controller)

1. `npm test` in `printweb/` green; `docker build --target test printweb` green.
2. Rebuild compose stack; in a browser (desktop 1440×900 and phone 390×844, EN + PL): upload a PDF + a JPG, set the JPG to `width 100 mm`, images per sheet 2, check preview; **no real print** unless the user asks — exercise Print, status and Print again against a temporary virtual printer (`docker compose exec print lpadmin -p TestPDF -E -v cups-pdf:/ -m lsb/usr/cups-pdf/cups-pdf.ppd`), then delete it (`lpadmin -x TestPDF`) and the test history entries.
3. Screenshots to the user.
