# printweb: scan module (replaces scanservjs) — design

## Intent

Drop scanservjs and give printweb a Scan module, so printing and scanning are one app with one Material Design 3 look, PL/EN, phone + desktop.
Each part can be switched off per deployment.
The user scans with an old USB HP DeskJet Ink Advantage 4515 (hpaio, flatbed, printer part unused): mostly documents to PDF and photos to JPEG.
Printing stays on the Brother HL-L2350DW over the network.

## Goals

- Scan module covering scanservjs features the user wants (list below) plus page edits it lacks (rotate, flip, crop, reorder).
- Modular deployment: print-only, scan-only, or both, chosen by env.
- Scans can be sent straight to the print queue.
- Optional OCR via a separate image variant; the default image has no OCR.
- Must keep working with older USB all-in-ones through hpaio (why hpaio is in the scan image).

## Non-goals

- ADF / feeder batch modes and manual double-sided collate (4515 is flatbed-only).
- Custom actions (scripts run on a scan, e.g. Paperless upload), custom pipelines/filters in config files.
- Swagger/API docs page, system info page.
- Deskew (automatic straightening) — maybe later.
- Our own REST service inside the `print` or `scan` containers (user chose approach A).

## Anti-goals

- A scan lost because the browser was closed or reloaded mid-batch.
- Two clients scanning at once and getting each other's pages or a wedged scanner.
- The default (non-OCR) image growing by the OCR toolchain.
- Breaking print-only setups that set nothing new in env.

## Decided by user

- **Approach A**: `print` (CUPS) and `scan` (saned) stay plain daemons reached over the network; printweb is the single app with all logic, split into a print module (today's code) and a scan module.
- OCR optional through an image variant built without it by default.
- Feature list: the draft below plus "worth adding" from scanservjs (filters, quality presets, TIFF, OCR to .txt, thumbnails); skip custom actions, feeder modes, config pipelines, API docs page.

- Compose is the target; k8s gets the hostNetwork + nodeSelector variant only.
- Old scans: no import, no README note.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Daemons unchanged (CUPS, saned); printweb = UI + all logic, talks IPP and SANE-net | 1 app, no internal APIs; processing/OCR runs on the web host; scan code shares the print process |
| B | printweb inside the privileged scan container, direct USB | Fewer parts; web app runs privileged; print-only deployments carry SANE |
| C (user's idea) | print-svc + scan-svc with own REST APIs + thin UI facade | Processing next to hardware, APIs for other clients, crash isolation; ~1.5–2× code, 3 apps, versioning between them |

User picked A: one host, one user, no other API clients today; the scan module stays a separate module so lifting it into a service later is a contained refactor.

## Design

### Topology and modularity

```
 [print]  CUPS   ──IPP :631──┐
 [scan]   saned  ──SANE :6566┼──► [printweb] UI + print module + scan module ◄── browser
                             │     env: MODULES, CUPS_SERVER, SANE_HOST
```

- New env `MODULES`, comma list of `print`, `scan`. Default `print` (existing deployments unchanged).
- `SANE_HOST` (default `localhost`) — where saned runs. The port is fixed at 6566: the SANE `net` backend cannot use a non-default port.
- `/api/config` (or the existing bootstrap call) tells the UI which modules are on; UI hides disabled ones; disabled module's API routes are not registered (404).
- printweb image gains `sane-utils` (scanimage client) and the SANE `net` backend only; it never touches USB. printweb runs `scanimage` with a generated `SANE_CONFIG_DIR` whose `dll.conf` = `net` and `net.conf` = `SANE_HOST` (+ `connect_timeout`).
- `scan` container: scanservjs removed (no Node, no port 8081). It runs only saned (hpaio/airscan backends as today, `SANE_FORCE_HPAIO_ONLY` kept). `saned.conf` must allow the printweb host; README documents `data_portrange` for bridge networks (host network today needs nothing).
- compose: `printweb` gets `MODULES=print,scan`, `SANE_HOST=localhost`; the `scan` service drops the `./storage/scans` mount.
- k8s (user only needs compose; decided by user): printweb gets `hostNetwork: true` and the same `nodeSelector` as `scan`, `SANE_HOST=localhost` — mirrors compose; no saned port-range work.
- Old scanservjs output in `./storage/scans` is left in place, not imported, not mentioned in README (decided by user; the user copies it over by hand).

### Scanner access

- Device list: `scanimage -L` through the net backend; cached, with a manual "refresh" in the UI (hpaio discovery is slow).
- Options: parsed from `scanimage -A -d <dev>` (source, mode, resolution list/range, geometry limits `-l -t -x -y`, brightness/contrast when the backend offers them). The UI shows only what the device reports.
- One scan at a time across all clients (in-process lock). A second request gets 409 `scanner_busy`; UI says the scanner is busy.
- saned unreachable → 502 `scanner_unreachable`; no device found → empty list with a hint.
- Scan output read as PNM/TIFF from `scanimage` stdout, converted with `sharp`.
- A scan in progress survives the browser closing: the server finishes it and adds the page to the batch.

### Scan flow (UI)

1. Scanner (auto-detected), source, mode (colour / grey / lineart), resolution (device list, defaults 150/300/600 when offered), area (A4, Letter, full bed, custom).
2. **Preview**: low-res scan (100 dpi) shown full bed; drag a rectangle to set the custom area; mm inputs next to it.
3. **Scan** adds one page to the current batch (flatbed: scan, swap paper, scan…).
4. Per page: rotate 90° left/right and 180°, flip horizontal/vertical, crop, brightness/contrast, filters (auto-level, auto-contrast, extra contrast, threshold, blur), delete, reorder. Edits are non-destructive (raw page kept, edit list stored, render on demand) so they can be undone/reset.
5. **Save as**:
   - PDF — all pages in one file; quality preset JPEG high / medium / low (small) or lossless (big).
   - JPEG (high / medium / low) or PNG — one file per page.
   - TIFF — uncompressed or LZW, one file per page.
   - OCR variant only: searchable PDF, plain text (.txt).
   - Filename default `scan-YYYY-MM-DD_HH-mm[-n].<ext>`, editable before save.
6. Saved files go to the **Scans library**; the batch is cleared after a successful save (with an option to keep it).
7. Settings (scanner, mode, dpi, area, format, quality) remembered per scanner in the browser, like print settings.

### Batch

- One shared server-side batch (no auth, like the print queue), stored under `<DATA_DIR>/scan-batch/` so a reload or a second device sees it.
- Pages: raw image + edit list + thumbnail.
- "Discard batch" with confirm.

### Scans library

- New env `SCANS_DIR`, default `<DATA_DIR>/scans`; compose mounts a named volume `printweb-scans:/scans`.
- List newest first: name, date, size, format, page count, thumbnail; total size + "Remove all" (confirm).
- Download, rename, delete (confirm).
- **Send to print**: copies the file into the print queue (PDF/JPEG/PNG/TIFF are accepted by the queue today) and switches to Print; only shown when the print module is on.
- No automatic expiry (like History).
- Same store pattern as the queue/history: mutex + atomic index write.

### OCR image variant

- Dockerfile targets: default `printweb` (no OCR) and `printweb-ocr` = default + `tesseract-ocr` + `tesseract-ocr-pol` + `tesseract-ocr-eng`.
- Compose/k8s reference the default image; README shows how to switch to `:ocr` tag.
- App detects `tesseract` on PATH at start; OCR formats are hidden when absent.
- Env `OCR_LANG`, default `pol+eng`.
- Searchable PDF: `tesseract … pdf` over the page images; text: `tesseract … txt`, pages joined with form feeds.

### UI layout

- Desktop top-bar switch, showing only enabled modules: `Print | History | Scan | Scans`.
- Scan view, 3 columns like Print: Settings | Preview (area select) | Batch (pages + save).
- Phone: a module switch in the top bar (`Print` / `Scan`, hidden when one module is off). Print keeps its tabs `Files | Settings | Preview | History`; Scan gets `Settings | Preview | Pages | Scans`.
- All strings EN + PL. Same components and spacing as the print module.

### API (new, scan module)

- `GET /api/scan/devices[?refresh=1]`, `GET /api/scan/devices/:id/options`
- `POST /api/scan/preview` → image; `POST /api/scan/pages` (scan one page into the batch)
- `GET /api/scan/batch`, `PATCH /api/scan/batch/pages/:id` (edits), `POST /api/scan/batch/order`, `DELETE /api/scan/batch/pages/:id`, `DELETE /api/scan/batch`
- `GET /api/scan/batch/pages/:id/image?size=thumb|full` (rendered with edits)
- `POST /api/scan/save` `{ format, quality, name, keepBatch }` → library entry
- `GET /api/scans`, `GET /api/scans/:id/file`, `PATCH /api/scans/:id {name}`, `DELETE /api/scans/:id`, `DELETE /api/scans`, `POST /api/scans/:id/print`
- Errors in the existing `{ code, message }` shape; codes: `scanner_busy` 409, `scanner_unreachable` 502, `ocr_unavailable` 400, `not_found` 404, `invalid_request` 400.

### Testing

- SANE `test` backend (fake scanner) in a test saned container or directly in the test stage, so CI and the controller can scan without hardware — same role cups-pdf played for print.
- Unit tests: option parsing, edit rendering (rotate/flip/crop/filters), PDF/TIFF/JPEG builders, library store, module toggling.
- Real-hardware check on forge with the 4515 by the user at the end.

## Builder's calls

- `MODULES` env instead of inferring modules from `CUPS_SERVER`/`SANE_HOST` presence: `CUPS_SERVER` already defaults to `localhost:631`, so presence can't mean "on".
- App and image keep the name `printweb` (renaming is cosmetic, can come later).
- One shared batch, server-side.
- Lossless PDF embeds PNG (pdf-lib supports JPEG/PNG only), not TIFF.
- Preview at 100 dpi (scanservjs default).
- Edits non-destructive.
- CI builds and pushes the OCR variant too, tags `ocr` and `<version>-ocr`, next to the default `latest`/`<version>`.
- Library is separate from print History (different lifecycle); "Send to print" creates a normal queue entry, so printing it lands in History as usual.

## Left to the builder

- Exact parsing of `scanimage -A` output and option naming per backend.
- Filter parameters (threshold level, blur radius, contrast amounts).
- Card/thumbnail styling, icons.
- Test-backend wiring (separate container vs. in-process `test` backend).
