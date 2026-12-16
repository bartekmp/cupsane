# printweb Scan Module Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace scanservjs with a Scan module inside printweb (scan, edit pages, save PDF/JPEG/PNG/TIFF/OCR, Scans library, send to print), with print and scan switchable per deployment.

**Architecture:** `print` (CUPS) and `scan` (saned) stay plain daemons. printweb gains `src/scan/*` (SANE client over the `net` backend via `scanimage`, page rendering with sharp, batch + library stores, output builders, routes) and `public/scan/*` (UI). `MODULES` env decides which routes and views exist.

**Tech Stack:** Node 26 ESM, Fastify 5, sharp, pdf-lib, beercss (MD3), `node --test`; `sane-utils` (scanimage) in the image; optional `tesseract-ocr`.

**Spec:** `docs/superpowers/specs/2026-12-05-printweb-scan-design.md`

## Global Constraints

- No new npm dependencies; use sharp, pdf-lib, Fastify already in `package.json`.
- All UI strings in `public/i18n/en.json` and `pl.json` with identical keys (`test/i18n.test.js` enforces); natural Polish.
- API errors use the existing `{ code, message }` shape via the `ERROR_MAP` in `src/routes.js`. Scan codes: `scanner_busy` 409, `scanner_unreachable` 502, `ocr_unavailable` 400, `not_found` 404, `invalid_request` 400.
- `MODULES` default `print`: a deployment that sets nothing new behaves exactly as today.
- Env: `MODULES`, `SANE_HOST` (default `localhost`), `SANE_PORT` (default `6566`), `SCANS_DIR` (default `<DATA_DIR>/scans`), `OCR_LANG` (default `pol+eng`).
- printweb never touches USB; it reaches saned only through the SANE `net` backend.
- One scan at a time across all clients.
- Stores (batch, library) follow the existing pattern: promise-chain mutex + atomic index write (tmp file + rename).
- Tests needing external binaries (`scanimage`, `tesseract`) skip when the binary is missing, like the LibreOffice tests.
- Commits: short one-line subjects, small per-area commits, no AI attribution of any kind.
- Never print to the real Brother printer and never touch the user's queue files during checks.

## Review Focus

1. saned down or scanner powered off → the device list and scans fail fast with 502 `scanner_unreachable`, not a multi-minute hang (Task 2 test: unreachable host returns within the connect timeout).
2. Two clients press Scan at the same time → second gets 409 `scanner_busy`, first scan unaffected (Task 2 lock test, Task 7 route test).
3. Browser closed or reloaded mid-scan → the page still lands in the batch (Task 7 test: aborted request, page present afterwards).
4. A 600 dpi colour A4 page (4960×7016 px) renders, saves and thumbnails without hitting the sharp pixel limit (Task 3 test).
5. Rename with Polish characters, slashes or an empty name → stored name is safe, downloads keep the Polish name via RFC 5987 (Task 6 + Task 7 tests).

---

### Task 1: Modules config and `/api/config`

**Files:**
- Modify: `printweb/src/config.js`, `printweb/src/server.js`
- Test: `printweb/test/config.test.js`, `printweb/test/modules.test.js`

**Interfaces:**
- Produces: `loadConfig(env)` adds `modules: string[]`, `saneHost`, `sanePort: number`, `scansDir`, `ocrLang`. `parseModules(value: string) → string[]` (throws `Error` on unknown names or empty list). `buildApp(config, deps)` registers print routes only when `config.modules` includes `print`, and exposes `GET /api/config → { modules: string[], ocr: boolean }` (`ocr` = `deps.ocrAvailable === true`). Later tasks hook scan routes into `buildApp` the same way.

- [ ] **Step 1: Failing tests**
  - `loadConfig({})` → `modules` `['print']`, `saneHost` `'localhost'`, `sanePort` `6566`, `scansDir` `'/data/scans'`, `ocrLang` `'pol+eng'`.
  - `parseModules('print, scan')` → `['print','scan']`; `parseModules('print,fax')` throws; `parseModules('')` throws.
  - `buildApp({ ...config, modules: ['scan'] }, deps)`: `GET /api/files` → 404 `not_found`; `GET /api/config` → `{ modules: ['scan'], ocr: false }`.
  - Default modules: `GET /api/files` → 200 (unchanged behaviour).
- [ ] **Step 2:** `cd printweb && npm test` → new tests FAIL.
- [ ] **Step 3:** Implement. `main()` stays print-only for now (scan deps arrive in Task 7).
- [ ] **Step 4:** `npm test` → all PASS.
- [ ] **Step 5:** Commit `printweb: MODULES env and /api/config`.

### Task 2: SANE client

**Files:**
- Create: `printweb/src/scan/sane.js`
- Modify: `printweb/Dockerfile` (base stage: add `sane-utils`)
- Test: `printweb/test/sane.test.js`, fixtures `printweb/test/fixtures/scanimage-*.txt`

**Interfaces:**
- Produces:
  - Errors: `ScannerUnreachableError`, `ScannerBusyError`, `ScanSettingError`.
  - `writeSaneConfig(dir, { backend = 'net', host, port, connectTimeoutS = 5 }) → Promise<void>` — writes `dll.conf` (= backend) and, for `net`, `net.conf` with `connect_timeout` and the host/port (verify `net.conf` host[:port] syntax in `man sane-net`).
  - `parseDeviceList(stdout) → [{ id, label }]` for `scanimage -f '%d%t%v %m%n'` output.
  - `parseOptions(stdout) → { sources: string[]|null, modes: string[], resolutions: number[], maxWidthMm, maxHeightMm, brightness: {min,max}|null, contrast: {min,max}|null, defaults: { source, mode, resolution } }` from `scanimage -A -d <id>`. A resolution range expands to those of `[75,100,150,200,300,600]` inside it; a list is kept as is, capped at 600.
  - `createScanner({ configDir, run = runScanimage }) → { listDevices({ refresh }), getOptions(id), scan(id, settings), preview(id, settings), isBusy() }`. `scan`/`preview` resolve `{ png: Buffer, dpi: number }`; `preview` forces 100 dpi and the full bed. `settings = { source?, mode, resolution, area: { x, y, width, height } (mm), brightness?, contrast? }`, validated against `getOptions` → `ScanSettingError`.
  - `runScanimage(args, { configDir, timeoutMs }) → Promise<Buffer>` (binary stdout; `SANE_CONFIG_DIR` set; spawn args, no shell). Timeouts: list/options 30 s, scan 300 s. Connection failures → `ScannerUnreachableError`.
- Lock: while a `scan`/`preview` runs, another rejects with `ScannerBusyError`; the device list is cached until `refresh`.

- [ ] **Step 1: Capture fixtures.** In a Debian container (`node:26-trixie-slim` + `sane-utils`) with `dll.conf` = `test`, save `scanimage -f '%d%t%v %m%n'` and `scanimage -A -d test:0` (and `test:1` if present) outputs as fixtures. Also write a hand-made fixture for an hpaio-like device: sources `Flatbed`, modes `Lineart|Gray|Color`, resolutions `75|100|150|200|300|600|1200`, `-x 0..215.9mm`, `-y 0..296.926mm`, `--brightness -1000..1000`, `--contrast -1000..1000`.
- [ ] **Step 2: Failing tests**
  - `parseDeviceList(fixture)` → contains `{ id: 'test:0', … }`.
  - hpaio fixture: `modes` `['Lineart','Gray','Color']`, `resolutions` `[75,100,150,200,300,600]`, `maxWidthMm` ≈ 215.9, `brightness` `{min:-1000,max:1000}`.
  - `scan()` with a fake `run` that resolves after a delay: a concurrent `scan()` rejects `ScannerBusyError`; after the first resolves, a new `scan()` succeeds.
  - Invalid mode / resolution 1200 / area beyond bed → `ScanSettingError`.
  - `scan()` builds args including `--format=png --mode Color --resolution 300 -l 0 -t 0 -x 210 -y 297` (assert on the fake `run` call).
  - Unreachable: `writeSaneConfig` to `127.0.0.1` port with nothing listening, `listDevices()` resolves to `[]` or rejects `ScannerUnreachableError` within 10 s (skip when `scanimage` missing).
  - Integration (skip when `scanimage` missing): `test` backend `scan('test:0', …)` → PNG buffer whose sharp metadata width ≈ area × dpi.
- [ ] **Step 3:** `npm test` → FAIL. **Step 4:** implement; `npm test` → PASS; `docker build --target test printweb` → PASS.
- [ ] **Step 5:** Commit `printweb: SANE client over the net backend`.

### Task 3: Page rendering (edits)

**Files:**
- Create: `printweb/src/scan/render.js`
- Test: `printweb/test/render.test.js`

**Interfaces:**
- Produces: `DEFAULT_EDITS = { rotate: 0, flipH: false, flipV: false, crop: null, brightness: 0, contrast: 0, filters: [] }`; `FILTERS = ['auto-level','auto-contrast','more-contrast','threshold','blur']`; `InvalidEditError`; `validateEdits(input) → edits` (rotate ∈ 0/90/180/270; crop `{x,y,width,height}` fractions 0–1 of the **raw** image, inside bounds, width/height > 0; brightness/contrast integers −100..100; filters ⊆ FILTERS, no duplicates); `renderPage(rawPng, edits, { maxDimension } = {}) → Promise<Buffer>` (PNG).
- Order: crop (raw coordinates) → rotate → flipV/flipH → brightness/contrast `linear(a, b)` with `a = (100 + contrast) / 100`, `b = brightness * 1.28 + 128 * (1 - a)` → filters in list order (`auto-level` = `normalise()`, `auto-contrast` = `normalise({ lower: 2, upper: 98 })`, `more-contrast` = `linear(1.3, …)` centred, `threshold` = greyscale + `threshold(128)`, `blur` = `blur(1)`) → resize to fit `maxDimension` when given. `limitInputPixels` = `MAX_IMAGE_PIXELS` from `convert.js`.

- [ ] **Step 1: Failing tests**
  - 200×100 raw, `rotate: 90` → 100×200.
  - Left half black / right half white, `flipH` → left pixel white.
  - `crop {x:0,y:0,width:0.5,height:1}` → width 100.
  - `threshold` → every pixel 0 or 255.
  - `brightness: 50` → mean higher than original.
  - `maxDimension: 320` on 4960×7016 raw → longest side 320 (Review Focus 4; blank image generated in-test).
  - `validateEdits({ rotate: 45 })`, `{ filters: ['sepia'] }`, `{ crop: {x:0.8,y:0,width:0.5,height:1} }` → `InvalidEditError`.
- [ ] **Step 2–4:** fail → implement → `npm test` PASS.
- [ ] **Step 5:** Commit `printweb: scan page rendering with edits`.

### Task 4: Batch store

**Files:**
- Create: `printweb/src/scan/batch.js`
- Test: `printweb/test/batch.test.js`

**Interfaces:**
- Consumes: `validateEdits`, `DEFAULT_EDITS` (Task 3); `NotFoundError`, `OrderMismatchError` from `src/store.js`.
- Produces: `createBatch(dir) → { list(), add({ png, dpi }), get(id), rawPath(id), setEdits(id, edits), reorder(ids), remove(id), clear() }`. Page = `{ id, createdAt, dpi, width, height, edits }`; files `<dir>/index.json` + `<dir>/<id>.png`. `list()` in batch order. Missing id → `NotFoundError`; `reorder` with a different id set → `OrderMismatchError`.

- [ ] **Step 1: Failing tests:** add two pages → `list()` order and dimensions; `setEdits` persists across a new `createBatch(dir)`; `reorder` swaps; `reorder` with a missing id throws `OrderMismatchError`; `remove` deletes the PNG; `clear` empties index and files; concurrent `add` ×5 → 5 pages (mutex).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** Commit `printweb: scan batch store`.

### Task 5: Output builders and OCR variant

**Files:**
- Create: `printweb/src/scan/output.js`
- Modify: `printweb/Dockerfile` (final stage `ARG WITH_OCR=0`; when `1` install `tesseract-ocr tesseract-ocr-pol tesseract-ocr-eng`; the test stage always installs them so OCR tests run in CI)
- Test: `printweb/test/output.test.js`

**Interfaces:**
- Produces:
  - `FORMATS = { pdf: ['high','medium','low','lossless'], jpeg: ['high','medium','low'], png: [], tiff: ['none','lzw'], 'pdf-ocr': [], txt: [] }`; `JPEG_QUALITY = { high: 92, medium: 80, low: 60 }`.
  - `InvalidFormatError`, `OcrUnavailableError`.
  - `hasTesseract() → Promise<boolean>`.
  - `buildOutputs(pages: [{ png, dpi }], { format, quality, ocrLang, ocrAvailable }) → Promise<[{ ext, mime, buffer, pageCount }]>`: `pdf`/`pdf-ocr`/`txt` → one output; `jpeg`/`png`/`tiff` → one per page. PDF page size = px / dpi × 72 pt; lossy PDF embeds JPEG at the preset quality, `lossless` embeds PNG. `pdf-ocr`/`txt` run `tesseract <filelist> stdout -l <ocrLang> pdf|txt` over per-page images carrying their dpi; txt pages joined with `\f`. OCR format while `ocrAvailable` false → `OcrUnavailableError`.

- [ ] **Step 1: Failing tests**
  - Two 2480×3508 @300 pages → `pdf` high: one output, 2 pages, each ≈ 595×842 pt (±1).
  - `jpeg` low buffer smaller than `jpeg` high for the same page; 2 pages → 2 outputs, ext `jpg`.
  - `tiff` `lzw` decodes with sharp, format `tiff`.
  - `{ format: 'gif' }` or `{ format: 'pdf', quality: 'ultra' }` → `InvalidFormatError`.
  - `pdf-ocr` with `ocrAvailable: false` → `OcrUnavailableError`.
  - OCR (skip without tesseract): page rendered from SVG text `HELLO 123` at 300 dpi → `txt` output contains `HELLO`; `pdf-ocr` output is a valid PDF with 1 page.
- [ ] **Step 2–4:** fail → implement → `npm test` PASS; `docker build --target test printweb` PASS; `docker build --build-arg WITH_OCR=1 printweb` succeeds and `tesseract --list-langs` in it lists `pol` and `eng`.
- [ ] **Step 5:** Commit `printweb: scan output formats and OCR image variant`.

### Task 6: Scans library store

**Files:**
- Create: `printweb/src/scan/library.js`
- Test: `printweb/test/library.test.js`

**Interfaces:**
- Consumes: `NotFoundError` from `src/store.js`.
- Produces: `InvalidNameError`; `sanitizeName(name) → string` (drops `/ \ :` and control chars, collapses whitespace runs to one space, trims, max 120 chars, empty → `InvalidNameError`); `createLibrary(dir) → { add({ name, ext, mime, buffer, pageCount, thumbnail }), list(), get(id), filePath(id), thumbnailPath(id), rename(id, name), remove(id), removeAll() }`. Entry = `{ id, name, ext, mime, size, pageCount, createdAt }` (`name` without extension). `list() → { entries (newest first), totalBytes }`. Files `<dir>/index.json`, `<dir>/<id>.<ext>`, `<dir>/<id>.thumb.jpg`.

- [ ] **Step 1: Failing tests:** add → listed with size; newest first; `totalBytes` sums; `rename(id, 'Faktura / zażółć')` → name `Faktura zażółć`; `rename(id, '  ')` → `InvalidNameError`; `remove` deletes file + thumb; `removeAll` empties; unknown id → `NotFoundError`; survives re-open.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** Commit `printweb: scans library store`.

### Task 7: Scan API routes

**Files:**
- Create: `printweb/src/scan/routes.js`
- Modify: `printweb/src/routes.js` (add scan errors to `ERROR_MAP`; extract the upload-to-queue body of `POST /api/files` into an exported `addToQueue(store, convert, buffer, filename, mime)` used by both), `printweb/src/server.js` (`buildApp` calls `registerScanRoutes` when modules include `scan`; `main()` builds scan deps: `writeSaneConfig` into a temp dir, `createScanner`, `createBatch(<dataDir>/scan-batch)`, `createLibrary(config.scansDir)`, `ocrAvailable = await hasTesseract()`)
- Test: `printweb/test/scan-routes.test.js`

**Interfaces:**
- Consumes: Tasks 2–6.
- Produces (JSON unless noted; `device` passed as query/body because SANE ids contain `:` and `/`):
  - `GET /api/scan/devices?refresh=1` → `[{ id, label }]`
  - `GET /api/scan/options?device=` → `parseOptions` result
  - `POST /api/scan/preview` `{ device, settings }` → `image/jpeg`
  - `POST /api/scan/pages` `{ device, settings }` → page (added to batch even if the client disconnected)
  - `GET /api/scan/batch` → pages; `GET /api/scan/batch/pages/:id/image?size=thumb|full` → `image/jpeg` (`thumb` maxDimension 320, `full` 2000)
  - `PATCH /api/scan/batch/pages/:id` `{ edits }` → page; `POST /api/scan/batch/order` `{ ids }`; `DELETE /api/scan/batch/pages/:id` → 204; `DELETE /api/scan/batch` → 204
  - `POST /api/scan/save` `{ format, quality, name?, keepBatch? }` → library entries created; default name `scan-YYYY-MM-DD_HH-mm` (local time), multi-file outputs get `-1`, `-2`…; thumbnail = first rendered page; empty batch → 400 `invalid_request`
  - `GET /api/scans` → `{ entries, totalBytes }`; `GET /api/scans/:id/file` (attachment, RFC 5987 name + ext); `GET /api/scans/:id/thumbnail`; `PATCH /api/scans/:id` `{ name }`; `DELETE /api/scans/:id`, `DELETE /api/scans` → 204
  - `POST /api/scans/:id/print` → queue entry via `addToQueue`; 404 `not_found` when print module is off.
  - Error map: `ScannerBusyError` 409 `scanner_busy`, `ScannerUnreachableError` 502 `scanner_unreachable`, `OcrUnavailableError` 400 `ocr_unavailable`, `ScanSettingError`/`InvalidEditError`/`InvalidFormatError`/`InvalidNameError` 400 `invalid_request`.

- [ ] **Step 1: Failing tests** (fake scanner returning a generated PNG; real batch/library in tmp dirs):
  - scan → batch has 1 page; save `pdf` high → one library entry, batch empty; `keepBatch: true` keeps it.
  - Fake scanner busy → `POST /api/scan/pages` 409 `scanner_busy`.
  - Fake scanner unreachable → `GET /api/scan/devices` 502 `scanner_unreachable`.
  - Aborted request: start `POST /api/scan/pages` with a slow fake scanner, abort the client, wait → batch has the page (Review Focus 3).
  - `GET /api/scans/:id/file` after rename to `Umowa zażółć` → `Content-Disposition` contains `filename*=UTF-8''Umowa%20za%C5%BC%C3%B3%C5%82%C4%87.pdf`.
  - `POST /api/scans/:id/print` → `GET /api/files` lists it; with `modules: ['scan']` → 404.
  - `pdf-ocr` with `ocrAvailable: false` → 400 `ocr_unavailable`.
  - Existing print route tests still pass (refactor of `addToQueue`).
- [ ] **Step 2–4:** fail → implement → `npm test` PASS.
- [ ] **Step 5:** Commit in two commits: `printweb: extract addToQueue`, `printweb: scan API routes`.

### Task 8: Scan container, compose, k8s, CI

**Files:**
- Modify: `scan/Dockerfile` (drop scanservjs stage, Node, npm, imagemagick, config files, port 8081), `scan/entrypoint.sh` (keep saned.conf seeding and `SANE_FORCE_HPAIO_ONLY`; `exec` saned in the foreground on `SANED_PORT`), delete `scan/scanservjs.config.js`, `scan/scanservjs.local.json`; `docker-compose.yml` (scan: drop `./storage/scans` mount; printweb: `MODULES=print,scan`, `SANE_HOST=localhost`, `SCANS_DIR=/scans`, volume `printweb-scans:/scans`); `printweb/Dockerfile` (`mkdir /scans` owned by node); `k8s/scan.yaml` (drop scanservjs port/volume), `k8s/printweb.yaml` (`hostNetwork: true`, same `nodeSelector` as scan, env as compose, `/scans` volume); `.github/workflows/build-and-push.yml` (printweb also builds `--build-arg WITH_OCR=1` tagged `ocr` / `<version>-ocr`); `README.md` (scan section: saned-only container, `MODULES`, `SANE_HOST`, OCR tags, `data_portrange` note for bridge networks). README says nothing about old `./storage/scans` content (user decision).

- [ ] **Step 1:** Edit files.
- [ ] **Step 2:** `docker compose --profile scan build scan` succeeds; `docker run` it with a mounted `dll.conf` = `test` and `SANE_FORCE_HPAIO_ONLY=0`; from printweb's test image, `scanimage -L` via `net` backend to it lists a `net:…:test:0` device.
- [ ] **Step 3:** `docker compose config` valid; `kubectl apply --dry-run=client -f k8s/` if kubectl present (skip otherwise).
- [ ] **Step 4:** Commits: `scan: saned only, drop scanservjs`, `deploy: enable scan module in compose and k8s`, `ci: build printweb OCR variant`, `docs: scan module in README`.

### Task 9: UI shell — modules, views, scan settings

**Files:**
- Create: `printweb/public/scan/scan-app.js`, `printweb/public/scan/scan-settings.js`
- Modify: `printweb/public/index.html`, `printweb/public/app.js`, `printweb/public/api.js`, `printweb/public/style.css`, `printweb/public/i18n/en.json`, `pl.json`
- Test: `printweb/test/scan-settings.test.js`

**Interfaces:**
- Consumes: `/api/config`, `/api/scan/devices`, `/api/scan/options` (Tasks 1, 7).
- Produces:
  - `api.js` wrappers for every Task 7 endpoint (`scanDevices`, `scanOptions`, `scanPreview` → Blob, `scanPage`, `scanBatch`, `patchScanPage`, `reorderScanPages`, `deleteScanPage`, `clearScanBatch`, `scanPageImageUrl(id, size, version)`, `saveScan`, `listScans`, `scanFileUrl`, `scanThumbnailUrl`, `renameScan`, `deleteScan`, `clearScans`, `printScan`, `getConfig`).
  - `scan-settings.js` (pure, like `settings.js`): `readScanSettings(storage)`, `writeScanSettings(storage, s)`, `restoreScanSettings(options, saved) → { source, mode, resolution, area, format, quality }` — key `printweb.scanSettings`, per device, last device remembered, invalid saved values fall back to device defaults; area presets `a4` (210×297), `letter` (215.9×279.4), `full`, `custom` clamped to the bed.
  - `scan-app.js`: `initScan({ config, showSnackbar, showError })`, `showScanView()`, `hideScanView()`, `showScansView()`, `hideScansView()`.
- Layout: desktop top-bar switch shows enabled views `Print | History | Scan | Scans`; phone shows a `Print / Scan` module switch (hidden when one module is off) and per-module tab bars: Print `Files | Settings | Preview | History`, Scan `Settings | Preview | Pages | Scans`. Only scan enabled → Scan view is the start view. Scan view = 3 columns (Settings | Preview | Pages) using the same panel components as Print; this task fills the Settings column (scanner select + refresh button, source, mode, resolution, area preset) and leaves Preview/Pages as empty panels with titles. Scanner unreachable/no devices → inline message in Settings.

- [ ] **Step 1:** Failing tests for `scan-settings.js` (saved values restored; unknown mode → default; area `letter` → 215.9×279.4; custom area larger than bed → clamped; per-device separation).
- [ ] **Step 2–4:** fail → implement → `npm test` PASS.
- [ ] **Step 5:** Commit `printweb: scan view shell and settings`.

### Task 10: UI — preview, area, scanning, page edits

**Files:**
- Create: `printweb/public/scan/geometry.js`, `printweb/public/scan/scan-preview.js`, `printweb/public/scan/scan-pages.js`
- Modify: `printweb/public/scan/scan-app.js`, `style.css`, i18n files
- Test: `printweb/test/scan-geometry.test.js`

**Interfaces:**
- Produces: `geometry.js` pure functions: `orientedRectToRaw(rect, { rotate, flipH, flipV }) → rect` and `rawRectToOriented(rect, …) → rect` (fractions 0–1; inverse of each other); `mmRectToFractions(areaMm, bedMm)`, `fractionsToMmRect(rect, bedMm)`.
- Preview column: **Preview** button (spinner while scanning), the bed image, drag to draw the area (sets area preset to `custom`, updates mm inputs x/y/width/height), mm inputs update the rectangle. **Scan** button adds a page; disabled while a scan runs; `scanner_busy` → snackbar.
- Pages column: thumbnails in batch order with page number; selecting a page opens the editor: rotate left/right/180, flip H/V, crop mode (drag on the oriented page; stored via `orientedRectToRaw`), brightness/contrast sliders (−100..100, applied on release), filter chips, move left/right, delete (confirm), reset edits. Thumbnails refresh with a cache-busting `version`. Batch reloads on view show (second device sees it). Discard batch (confirm).

- [ ] **Step 1:** Failing tests: `orientedRectToRaw` then `rawRectToOriented` round-trips for every rotate × flip combination; rotate 90 maps oriented top-left quarter to the raw bottom-left quarter (pin the convention in the test); mm ↔ fraction round-trip.
- [ ] **Step 2–4:** fail → implement → `npm test` PASS.
- [ ] **Step 5:** Commit `printweb: scan preview, area and page editor`.

### Task 11: UI — save and Scans library

**Files:**
- Create: `printweb/public/scan/scans-library.js`
- Modify: `printweb/public/scan/scan-app.js`, `printweb/public/app.js` (send-to-print switch), `style.css`, i18n files

**Interfaces:**
- Consumes: `saveScan`, `listScans`, `renameScan`, `deleteScan`, `clearScans`, `printScan` (Task 9 wrappers); `config.ocr`, `config.modules`.
- Save panel (bottom of Pages column): format select (PDF, JPEG, PNG, TIFF; plus "Searchable PDF (OCR)" and "Text (OCR)" only when `config.ocr`), quality select filtered by format (`FORMATS` values; labels translated), name field (placeholder = default name), "Keep pages after saving" switch, Save button → snackbar → switches to Scans unless keep.
- Scans view: header with total size + Remove all (confirm); cards newest first: thumbnail, name.ext, date (UI locale), size, pages; actions Download (`download` attr), Rename (dialog), Delete (confirm), **Send to print** (only when print module on) → `printScan` → switch to Print view, refresh queue, snackbar. Buttons disabled while their request runs.

- [ ] **Step 1:** Implement (no DOM tests in this project; logic stays in tested modules).
- [ ] **Step 2:** `npm test` → PASS (i18n parity).
- [ ] **Step 3:** Commit `printweb: save scans and Scans library`.

---

## Controller verification (after Task 11)

1. `npm test` and `docker build --target test printweb` green.
2. Run a throwaway saned container with the SANE `test` backend; point printweb (`MODULES=print,scan`) at it; in a browser at 1440×900 and 390×844, PL + EN: preview, area drag, 2 scans, rotate/flip/crop/filters, save PDF + JPEG, rename, download, Send to print (queue only — never press Print to the Brother), Remove all for test scans only.
3. `MODULES=scan` → no Print/History; `MODULES=print` → no Scan/Scans.
4. OCR image (`WITH_OCR=1`) shows OCR formats; default image hides them.
5. Clean up the throwaway container, test scans and any queue entries the check added (by id only).
6. Remind the user to copy old `./storage/scans` content by hand; the real 4515 check is the user's.
