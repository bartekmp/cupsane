# Modular split + printweb Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split cupsane into `print`, `scan`, `printweb` images and build printweb: a no-auth responsive web UI to upload, arrange, preview and print files via CUPS.

**Architecture:** Monorepo with one directory per image. printweb is a Node/Fastify app that converts uploads to PDF (LibreOffice / pdf-lib / sharp), builds the final job PDF with pdf-lib (single source for preview and print), and prints via CUPS client CLI against `CUPS_SERVER`. State is a JSON index + files on `/data`.

**Tech Stack:** Node 26 (ESM, `node:test`), Fastify 5, `@fastify/multipart`, `@fastify/static`, pdf-lib, sharp, pdfjs-dist, beercss + material-symbols (MD3 UI), LibreOffice headless, `cups-client`, Alpine (print/scan), Debian trixie-slim (printweb), Docker Compose profiles, GitHub Actions matrix.

**Spec:** `docs/superpowers/specs/2026-12-04-modular-split-and-printweb-design.md`

## Global Constraints

- Images: `bartekmp/cupsane-{print,scan,printweb}` + `ghcr.io/bartekmp/cupsane-{print,scan,printweb}`; old `bartekmp/cupsane` no longer built.
- Ports (host networking): CUPS 631 (k8s hostPort 8631), saned 6566, scanservjs 8081 (k8s hostPort 8632), printweb `PORT` default **8633**.
- `print` container: not privileged, no USB mount by default. `scan`: privileged + USB.
- printweb env: `CUPS_SERVER` default `localhost:631`, `DATA_DIR` default `/data`, `RETENTION_HOURS` default `72`, `MAX_UPLOAD_MB` default `50`, `PORT` default `8633`.
- No authentication anywhere in printweb.
- UI: Material Design 3 via Beer CSS + Material Symbols, self-hosted (no CDN). Languages: `pl` and `en`.
- API error body: `{ code: string, message: string }` (`message` = English fallback/detail). Codes: `unsupported_type`, `conversion_failed`, `too_large`, `range_invalid`, `not_found`, `order_mismatch`, `nothing_selected`, `cups_error`.
- USB printers supported via opt-in override (`docker-compose.usb-print.yml`, commented block in `k8s/print.yaml`).
- Preview PDF and printed PDF must be produced by the same `buildJobPdf` call.
- Commits: short one-line messages, no AI attribution lines.

## Review Focus

1. Uploaded filename with spaces, unicode or `../` → stored under generated id; original name only in metadata; no path escape. (Task 4 test)
2. Invalid page range (`5-2`, `0`, `abc`, beyond page count) → 400 with readable message; empty string = all pages. (Task 6 test)
3. Unsupported or corrupt file (random bytes as `.pdf`, `.exe`) → upload rejected with 415/422, nothing left in `/data`. (Task 5 + Task 8 tests)
4. CUPS unreachable / printer offline → `/api/printers` and `/api/print` return 502 with CUPS stderr; `/api/files` still works. (Task 7 + Task 8 tests)
5. Two office uploads at once → both converted (LibreOffice calls serialized), index.json not corrupted (writes serialized). (Task 4 + Task 5 tests)

## File Structure

```
print/Dockerfile, print/entrypoint.sh, print/cupsd.conf
scan/Dockerfile, scan/entrypoint.sh, scan/saned.conf, scan/scanservjs.local.json, scan/scanservjs.config.js
printweb/
  Dockerfile, package.json
  src/config.js       env -> config object
  src/server.js       buildApp(config, deps) + main
  src/store.js        files + index.json on DATA_DIR, retention sweep
  src/convert.js      any upload -> PDF
  src/job.js          parsePageRanges, buildJobPdf
  src/cups.js         listPrinters, getPrinterOptions, printPdf
  src/routes.js       HTTP API
  public/index.html, public/app.js, public/style.css
  test/*.test.js, test/fixtures/
docker-compose.yml (profiles), k8s/{print,scan,printweb}.yaml
.github/workflows/build-and-push.yml (matrix)
```
Deleted: root `Dockerfile`, `entrypoint.sh`, `config/`, `cupsd-deployment.yaml`.

---

### Task 1: print image

**Files:**
- Create: `print/Dockerfile`, `print/entrypoint.sh`
- Move: `config/cupsd.conf` → `print/cupsd.conf`

- [ ] **Step 1:** `print/Dockerfile` from `alpine:edge` with only: `cups cups-filters cups-pdf@testing ghostscript gutenprint hplip avahi-libs libusb py3-dbus`. Copy `cupsd.conf` to `/etc/cups/` and `/opt/defaults/`. `EXPOSE 631`.
- [ ] **Step 2:** `print/entrypoint.sh`: seed `cupsd.conf` if `/etc/cups` empty (same logic as current root entrypoint), then `exec /usr/sbin/cupsd -f`.
- [ ] **Step 3: Verify**

Run: `docker build -t cupsane-print print && docker run --rm -d --name cp --network host cupsane-print && sleep 3 && curl -s -o /dev/null -w '%{http_code}' http://localhost:631/ && docker exec cp lpadmin -p test -E -v ipp://192.168.0.27/ipp/print -m everywhere && docker exec cp lpstat -p test; docker rm -f cp`
Expected: `200`, then `printer test is idle`. (If port 631 is taken on the host, stop the old container first.)

- [ ] **Step 4: Commit** — `git commit -m "feat(print): add standalone CUPS image"`

### Task 2: scan image

**Files:**
- Create: `scan/Dockerfile`, `scan/entrypoint.sh`
- Move: `config/saned.conf`, `config/scanservjs.local.json`, `config/scanservjs.config.js` → `scan/`

- [ ] **Step 1:** `scan/Dockerfile`: current root Dockerfile minus CUPS packages (`cups cups-filters cups-pdf ghostscript gutenprint`) and minus cupsd.conf. Keep scanservjs stage, SANE sed block, hplip + hpaio. `EXPOSE 6566 8081`.
- [ ] **Step 2:** `scan/entrypoint.sh`: current saned + net-backend logic; last line `cd /app && exec node ./server/server.js`.
- [ ] **Step 3: Verify**

Run: `docker build -t cupsane-scan scan && docker run --rm -d --name cs --privileged --network host -v /var/run/dbus:/var/run/dbus -v /dev/bus/usb:/dev/bus/usb cupsane-scan && sleep 5 && curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/ && docker exec cs scanimage -L; docker rm -f cs`
Expected: `200`, and the USB HP device listed.

- [ ] **Step 4:** Delete root `Dockerfile`, `entrypoint.sh`, `config/`.
- [ ] **Step 5: Commit** — `git commit -m "feat(scan): add standalone scanner image"`

### Task 3: printweb scaffold

**Files:**
- Create: `printweb/package.json`, `printweb/src/config.js`, `printweb/src/server.js`, `printweb/test/server.test.js`

**Interfaces:**
- Produces: `loadConfig(env = process.env) -> { port, cupsServer, dataDir, retentionHours, maxUploadBytes }`; `buildApp(config, deps) -> FastifyInstance` where `deps = { store, convert, cups }` (injected so tests can fake them).

- [ ] **Step 1:** `package.json`: `"type": "module"`, scripts `start: node src/server.js`, `test: node --test`. Deps: `fastify@5 @fastify/multipart @fastify/static pdf-lib sharp pdfjs-dist`.
- [ ] **Step 2: Failing tests** in `test/server.test.js`:

```js
test('loadConfig defaults', () => {
  assert.deepEqual(loadConfig({}), { port: 8633, cupsServer: 'localhost:631',
    dataDir: '/data', retentionHours: 72, maxUploadBytes: 50 * 1024 * 1024 });
});
test('GET /api/health', async () => {
  const app = buildApp(loadConfig({}), fakeDeps());
  const res = await app.inject('/api/health');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
});
```
- [ ] **Step 3:** Run `npm test` in `printweb/` → FAIL.
- [ ] **Step 4:** Implement both. `server.js` runs `main()` only when executed directly (`import.meta.url === pathToFileURL(process.argv[1]).href`).
- [ ] **Step 5:** `npm test` → PASS.
- [ ] **Step 6: Commit** — `git commit -m "feat(printweb): scaffold fastify app"`

### Task 4: store

**Files:** Create `printweb/src/store.js`, `printweb/test/store.test.js`

**Interfaces:**
- Produces: `createStore(dataDir) -> Store`:
  - `type FileEntry = { id: string, name: string, mime: string, size: number, pageCount: number, uploadedAt: number, selected: boolean, pages: string }`
  - `add({ name, mime, size, pageCount }, originalBuffer, pdfBuffer) -> Promise<FileEntry>` (appended last, `selected: true`, `pages: ''`)
  - `list() -> Promise<FileEntry[]>` (in user order)
  - `update(id, { selected?, pages? }) -> Promise<FileEntry>`; throws `NotFoundError`
  - `reorder(ids: string[]) -> Promise<FileEntry[]>`; throws `Error` if ids set ≠ stored set
  - `remove(id) -> Promise<void>`
  - `pdfPath(id) -> string`
  - `sweep(maxAgeMs, now = Date.now()) -> Promise<string[]>` (removed ids)
- Layout: `${dataDir}/index.json`, `${dataDir}/files/<id>.orig`, `${dataDir}/files/<id>.pdf`. id = `crypto.randomUUID()`.

- [ ] **Step 1: Failing tests** (tmp dir via `fs.mkdtemp`):
  - add + list returns entry with given name, `selected: true`, `pages: ''`.
  - name `'../../etc/passwd é.pdf'` → file stored at `files/<uuid>.pdf`, nothing written outside dataDir, `name` preserved.
  - reorder `[b, a]` → list order `[b, a]`; reorder with unknown id throws.
  - update unknown id rejects with `NotFoundError`.
  - remove deletes both files and entry.
  - sweep with entry `uploadedAt = now - 73h` and `maxAgeMs = 72h` removes it, keeps newer one.
  - 10 concurrent `add()` calls → `list().length === 10` (index writes serialized).
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** Implement. Serialize all index mutations through one promise-chain mutex; write index via temp file + `rename`.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(printweb): add file store with retention"`

### Task 5: convert

**Files:** Create `printweb/src/convert.js`, `printweb/test/convert.test.js`, fixtures `test/fixtures/{sample.pdf,sample.png,sample.jpg,sample.txt,sample.docx,garbage.pdf}`

**Interfaces:**
- Produces: `toPdf(buffer, filename) -> Promise<{ pdf: Buffer, pageCount: number }>`; throws `UnsupportedTypeError` (unknown extension) or `ConversionError` (corrupt input / soffice failure).
- Routing by lowercase extension:
  - `.pdf` → load with pdf-lib (rejects encrypted/corrupt → `ConversionError`), return as-is.
  - `.jpg .jpeg .png` → pdf-lib embed; `.webp .tif .tiff .gif .bmp` → sharp → PNG → embed (`.heic` only if sharp build supports it, else `UnsupportedTypeError`). One page sized to the image at 72 dpi (layout/fit happens later in `buildJobPdf`).
  - `.txt .doc .docx .odt .rtf .xls .xlsx .ods .csv .ppt .pptx .odp` → `soffice --headless --convert-to pdf --outdir <tmp> <file>` with `-env:UserInstallation=file:///tmp/lo-profile`; calls serialized through a promise-chain queue; 120 s timeout.

- [ ] **Step 1: Failing tests:**
  - pdf fixture → `pageCount` equals fixture's count.
  - png and jpg → `pageCount === 1`.
  - `garbage.pdf` (random bytes) → rejects `ConversionError`.
  - `x.exe` → rejects `UnsupportedTypeError`.
  - txt + docx → `pageCount >= 1`; two docx converted via `Promise.all` both succeed. Mark these `{ skip: !hasSoffice }` locally; they run in the Docker test step (Task 10).
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → PASS (soffice tests skipped locally).
- [ ] **Step 5: Commit** — `git commit -m "feat(printweb): convert uploads to pdf"`

### Task 6: job builder

**Files:** Create `printweb/src/job.js`, `printweb/test/job.test.js`

**Interfaces:**
- Produces:
  - `parsePageRanges(spec: string, pageCount: number) -> number[]` (0-based indices, in given order, duplicates allowed). `''` → all. Throws `RangeSpecError` with message naming the bad token.
  - `PAPER_SIZES: Record<string, [widthPt, heightPt]>` — `A3 [842,1191]`, `A4 [595,842]`, `A5 [420,595]`, `B5 [499,709]`, `Letter [612,792]`, `Legal [612,1008]`.
  - `buildJobPdf(sources: { pdf: Buffer, pages: string }[], layout: { paper: string, orientation: 'auto'|'portrait'|'landscape', marginMm: number, fit: boolean }) -> Promise<Buffer>`

Layout algorithm (per selected source page): output page = paper size, swapped if `landscape`, or if `auto` and source page is wider than tall. Printable box = page minus `marginMm * 72 / 25.4` on each side. Scale = `fit ? min(boxW/srcW, boxH/srcH) : min(1, boxW/srcW, boxH/srcH)`. Embed with `embedPage` and center in box.

- [ ] **Step 1: Failing tests:**
  - `parsePageRanges('1-3,5', 6)` → `[0,1,2,4]`; `('', 3)` → `[0,1,2]`; `('3-1', 5)`, `('0', 5)`, `('7', 5)`, `('abc', 5)` each throw `RangeSpecError`.
  - two sources (3 pages, 2 pages) with pages `'2-3'` and `''` → output 4 pages.
  - A4, `orientation: 'auto'`, landscape source page → output page size `[842, 595]`.
  - Letter source on A4, `fit: false`, margin 0 → content scaled ≤ 1 and fits inside page (check via embedded page draw by asserting output page size `[595,842]` and no throw); `fit: true`, margin 10 mm on a tiny 100×100 source → scale > 1 (expose `computePlacement(srcW, srcH, layout) -> { pageW, pageH, x, y, scale }` and test it directly).
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(printweb): build job pdf with ranges and layout"`

### Task 7: CUPS client

**Files:** Create `printweb/src/cups.js`, `printweb/test/cups.test.js`

**Interfaces:**
- Produces `createCups({ server, run })` where `run(cmd, args, { input? }) -> Promise<{ stdout, stderr }>` (default: `execFile` with env `CUPS_SERVER=server`; rejects with `CupsError(stderr)` on non-zero exit). Methods:
  - `listPrinters() -> Promise<{ name: string, isDefault: boolean }[]>` — `lpstat -e` for names, `lpstat -d` for default (`no system default destination` → none).
  - `getPrinterOptions(name) -> Promise<{ key, label, default, choices: string[] }[]>` — parse `lpoptions -p <name> -l` lines `Key/Label: a *b c`; keep only keys `PageSize, Duplex, ColorModel, cupsPrintQuality, print-quality, print-color-mode, sides, InputSlot, MediaType`.
  - `printPdf(name, pdfBuffer, options: Record<string,string>, copies: number) -> Promise<{ jobId: string }>` — `lp -d <name> -n <copies> -o k=v ... -` with PDF on stdin; parse `request id is <printer>-<n>`.
- Note: options use the printer's own PPD keys/values (works for driverless `everywhere` queues), not hard-coded IPP names.

- [ ] **Step 1: Failing tests** with fake `run`:
  - `lpstat -e` stdout `"Office\nHP_27\n"`, `lpstat -d` stdout `"system default destination: HP_27\n"` → `[{name:'Office',isDefault:false},{name:'HP_27',isDefault:true}]`.
  - lpoptions fixture with `PageSize/Media Size: *A4 Letter Legal`, `Duplex/2-Sided Printing: *None DuplexNoTumble DuplexTumble`, `ColorModel/Output Mode: *RGB Gray`, `Resolution/Resolution: *600dpi` → 3 options, PageSize default `'A4'`, Resolution dropped.
  - `printPdf('HP_27', buf, {Duplex:'DuplexNoTumble'}, 2)` → `run` called with `['-d','HP_27','-n','2','-o','Duplex=DuplexNoTumble','-']` and `input` = buf; returns `{ jobId: 'HP_27-14' }` for stdout `request id is HP_27-14 (1 file(s))`.
  - fake `run` rejecting → `listPrinters()` rejects `CupsError`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(printweb): add cups cli client"`

### Task 8: HTTP API

**Files:** Create `printweb/src/routes.js`, `printweb/test/routes.test.js`; modify `printweb/src/server.js` (register routes, multipart with `limits.fileSize = maxUploadBytes`, static `public/`, retention sweep every hour + at startup).

**Interfaces:**
- Consumes: Store (Task 4), `toPdf` (Task 5), `buildJobPdf`/`parsePageRanges` (Task 6), cups (Task 7).
- Produces (JSON unless noted):
  - `GET /api/files` → `FileEntry[]`
  - `POST /api/files` (multipart, field `file`, multiple allowed) → `FileEntry[]` added; 415 `UnsupportedTypeError`, 422 `ConversionError`, 413 too large
  - `PATCH /api/files/:id` body `{ selected?, pages? }` → `FileEntry`; 400 if `pages` invalid for its `pageCount`; 404 unknown
  - `PUT /api/files/order` body `{ ids }` → `FileEntry[]`; 400 on mismatch
  - `DELETE /api/files/:id` → 204
  - `GET /api/printers` → `{ name, isDefault }[]`; 502 on `CupsError`
  - `GET /api/printers/:name/options` → options array; 502 on `CupsError`
  - `POST /api/preview` body `JobRequest` → `application/pdf`
  - `POST /api/print` body `JobRequest` → `{ jobIds: string[] }`; 502 on `CupsError` with `{ error: stderr }`
  - `type JobRequest = { printer: string, merge: boolean, copies: number, layout: {paper, orientation, marginMm, fit}, options: Record<string,string> }` — sources = selected files in stored order with their `pages`. `merge: true` → one `buildJobPdf` + one `printPdf`; `false` → one per file. Preview always returns the merged PDF of the same sources. 400 if no file selected.
  - Errors: `{ code, message }` per Global Constraints.

- [ ] **Step 1: Failing tests** (`app.inject`, real store on tmp dir, real `toPdf`/`buildJobPdf`, fake cups):
  - upload `sample.pdf` → 200, then `GET /api/files` has 1 entry.
  - upload `x.exe` → 415 `code: 'unsupported_type'`; upload `garbage.pdf` → 422 `code: 'conversion_failed'`; `/data/files` empty afterwards.
  - PATCH pages `'9'` on 3-page file → 400 `code: 'range_invalid'`.
  - preview with two selected files → `content-type: application/pdf`, page count = sum of ranges.
  - print with `merge: false` and two files → fake `printPdf` called twice, response `jobIds.length === 2`.
  - fake cups rejecting `CupsError('printer offline')` → `/api/print` 502 `{code:'cups_error', message:'printer offline'}`, while `GET /api/files` still 200.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(printweb): add http api"`

### Task 9: frontend

**Files:** Create `printweb/public/index.html`, `printweb/public/app.js`, `printweb/public/i18n.js`, `printweb/public/i18n/en.json`, `printweb/public/i18n/pl.json`, `printweb/public/style.css`; serve from `node_modules`: `pdfjs-dist/build/` under `/vendor/pdfjs/`, `beercss/dist/cdn/` under `/vendor/beercss/`, `material-symbols` font under `/vendor/symbols/` (modify `server.js`, add deps `beercss material-symbols`).

**Interfaces:**
- `i18n.js` exports `t(key, params?) -> string`, `setLang('pl'|'en')`, `getLang()`; `en.json` and `pl.json` have identical key sets (unit test in `test/i18n.test.js` asserts this and that every `code` from Global Constraints has an `error.<code>` key).

**Behavior (from spec):**
- Layout ≥ 900 px: 3 columns files | settings | preview. Below: single column with step tabs Files → Settings → Preview, sticky bottom Print button.
- Files panel: upload button (`multiple`, also drag-and-drop on desktop), per file: checkbox (selected), name, page count, page-range input (validated on blur via PATCH, error shown inline), ▲/▼ reorder buttons (touch-safe, no drag needed), delete. "Merge into one job" toggle.
- Settings panel: printer dropdown (default preselected), copies, orientation, margins (mm), fit-to-page, then one dropdown per option from `/api/printers/:name/options` with friendly labels for known keys (`Duplex`: None→Off, DuplexNoTumble→Long edge, DuplexTumble→Short edge; `ColorModel`: RGB→Color, Gray→B&W). `layout.paper` = selected `PageSize` if in `PAPER_SIZES`, else `A4`; same value also sent as option.
- Preview: re-fetch `/api/preview` (debounced 400 ms) on any change; render all pages with pdf.js into canvases; apply CSS `filter: grayscale(1)` when color option value matches `/gray|mono|monochrome/i`.
- Print: POST `/api/print`, show job ids or error banner. Poll `/api/files` every 10 s so other devices' uploads appear.
- Errors from API shown in an MD3 snackbar, translated via `t('error.' + code)`, CUPS detail appended; never `alert()`.
- MD3 via Beer CSS: top app bar (title + language switch PL/EN + light/dark from system), cards for panels, filled/tonal buttons, FAB-style Print on mobile, Material Symbols icons. All visible strings via `t()`.

- [ ] **Step 1:** Implement.
- [ ] **Step 2: Verify manually**

Run: `cd printweb && DATA_DIR=$(mktemp -d) CUPS_SERVER=localhost:631 npm start`, open `http://localhost:8633` on laptop and phone (same LAN): upload pdf + png, reorder, set pages `1`, toggle B&W, confirm preview updates.
Expected: preview shows selected pages in chosen order; phone layout shows tabs + sticky Print; switching PL/EN changes all labels and persists after reload; `npm test` passes i18n key-parity test.

- [ ] **Step 3: Commit** — `git commit -m "feat(printweb): add responsive ui with pdf preview"`

### Task 10: printweb image

**Files:** Create `printweb/Dockerfile`, `printweb/.dockerignore` (`node_modules`, `test/fixtures` not ignored)

- [ ] **Step 1:** Multi-stage on `node:26-trixie-slim`: `apt-get install --no-install-recommends cups-client libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui fonts-dejavu fonts-liberation`; `npm ci --omit=dev`; `VOLUME /data`; `EXPOSE 8633`; `CMD ["node","src/server.js"]`. Add a `test` stage (`npm ci && npm test`) built in CI.
- [ ] **Step 2: Verify**

Run: `docker build --target test printweb && docker build -t cupsane-printweb printweb`
Expected: test stage passes with **no skipped soffice tests**; final image builds.

- [ ] **Step 3: Commit** — `git commit -m "feat(printweb): add container image"`

### Task 11: compose, k8s, README

**Files:** Modify `docker-compose.yml`, `README.md`; Create `k8s/print.yaml`, `k8s/scan.yaml`, `k8s/printweb.yaml`; Delete `cupsd-deployment.yaml`

- [ ] **Step 1:** `docker-compose.yml`: services `print` (profile `print`, host net, volumes cups-config/cache/spool, `/var/run/dbus` for discovery, not privileged), `scan` (profile `scan`, privileged, USB, dbus, scans volume), `printweb` (profile `printweb`, host net, `./storage/printweb:/data`, env defaults). Images from `build:` context for local testing + `image:` tags.
- [ ] **Step 1b:** `docker-compose.usb-print.yml` override: `print` gets `privileged: true`, `/dev/bus/usb:/dev/bus/usb`. Usage: `docker compose -f docker-compose.yml -f docker-compose.usb-print.yml --profile print up -d`. Verify with a USB printer attached (or the USB all-in-one): `docker compose exec print lpinfo -v | grep usb` lists a `usb://` URI.
- [ ] **Step 2:** k8s manifests (`k8s/print.yaml` includes a commented `privileged` + USB volume block for USB printers): one Deployment + Service each, mirroring current `cupsd-deployment.yaml` (nodeSelector `workstation` only on scan; hostPorts 8631 / 6566+8632 / 8633; printweb `CUPS_SERVER=cupsane-print:8631` via Service).
- [ ] **Step 3:** README: components table, compose profile examples (print only / scan only / all), adding the network printer driverlessly (`lpadmin -p <name> -E -v ipp://<ip>/ipp/print -m everywhere`), printweb env table, USB printer override usage, USB all-in-one caveat, migration note from `bartekmp/cupsane`.
- [ ] **Step 4: Verify**

Run: `docker compose --profile print --profile printweb up -d --build && curl -s localhost:8633/api/health && curl -s localhost:8633/api/printers; docker compose --profile print --profile printweb down`
Expected: `{"ok":true}` and a JSON printer list (empty until a queue is added).

- [ ] **Step 5: Commit** — `git commit -m "feat: compose profiles and per-component k8s manifests"`

### Task 12: CI matrix

**Files:** Modify `.github/workflows/build-and-push.yml`

- [ ] **Step 1:** `build-and-push` gets `strategy.matrix.component: [print, scan, printweb]`; `context: ${{ matrix.component }}`; images `bartekmp/cupsane-${{ matrix.component }}` and `ghcr.io/${{ github.repository_owner }}/cupsane-${{ matrix.component }}`; cache scope per component (`type=gha,scope=${{ matrix.component }}`). Add a `printweb` test step: `docker build --target test printweb` before push (only when `matrix.component == 'printweb'`). `version` job unchanged (one shared tag).
- [ ] **Step 2: Verify** — `git push` to `cupsane-modular`, then `gh run watch` → three build jobs green. (Docker Hub push needs `DOCKERHUB_*` secrets on the private repo; if absent, the login step fails — set them or temporarily push only to GHCR.)
- [ ] **Step 3: Commit** — `git commit -m "ci: build print, scan and printweb images"`
