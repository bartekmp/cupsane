# printweb: print queue + history — design

## Intent

The Files tab becomes a real print queue: printing empties it.
Printed work is not lost: it moves to a History tab where every job can be inspected and its files downloaded later: the original uploads in their own format (doc/docx/odt, images, txt, PDF, …) and the print job, i.e. the PDF printweb converted them into and sent to CUPS.

Terminology: **original** = the file as uploaded, any supported format. **Print job** = what CUPS received; always a PDF, because printweb converts every format to PDF so preview == print.
History lives on its own volume (the user mounts NAS storage there), so size is not a concern; the user cleans it up by hand.

## Goals

- Files tab = queue of files waiting to be printed.
- "Clear all" on the queue.
- Print moves the printed files out of the queue into a history entry.
- History tab: one entry per Print press, with time, printer, settings, requester, and downloads.
- Downloads: every original upload, and every PDF sent to CUPS (one merged PDF, or one per file when merge is off).
- History total size counter, "Remove all", per-entry delete.
- "Print again" on a history entry (reprint A, decided by user).
- CUPS status per print job, with "Archived" once CUPS no longer knows the job (decided by user).
- Image placement per image file + several images per sheet (decided by user).

## Non-goals

- Android share target (dropped by user: needs HTTPS + installable PWA).
- Re-queueing originals from history ("Back to queue", reprint option B — user picked A only).
- Cancelling CUPS jobs from the app.
- Auth / per-user history (no-auth design stays).

## Anti-goals

- A printed file that vanishes without a history entry (e.g. queue cleared, history write failed).
- A file the printer rejected disappearing from the queue.
- Automatic expiry deleting history the user did not delete.

## Decided by user

- Queue is cleared of printed files on Print; they move to History.
- "Clear all" empties the queue.
- History keeps the **original uploads** (downloadable individually) — closer to approach B below.
- History has a total-size counter and "Remove all".
- History storage goes to a NAS-backed volume; size is not a concern.
- Reprint = A: "Print again" sends the entry's print job(s) with the same settings to the same printer, after a confirm, and records a new history entry.
- CUPS status shown per print job; a job CUPS has forgotten shows "Archived".

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | History keeps only the printed job PDF(s) + JSON record | Small; originals lost |
| **B (picked, without re-queue)** | History keeps originals + printed job PDF(s) + JSON record | More storage (fine on NAS); originals downloadable |

The user picked B for the originals. The "re-queue from history" part of B is left out (not asked).

## Design

### Storage

- New env `HISTORY_DIR`, default `<DATA_DIR>/history`. Users can mount a separate volume (NAS) there.
- Layout: `HISTORY_DIR/index.json` (array of entries, newest first) + `HISTORY_DIR/<entryId>/` holding the entry's files.
  - originals: `orig-<n>` (stored name; display name lives in the JSON)
  - printed PDFs: `job-<n>.pdf`
- Moving files from the queue copies them (the history volume may be another filesystem, so `rename` can fail with EXDEV), then deletes them from the queue.
- The queue retention sweep (`RETENTION_HOURS`) does not touch history. History never expires on its own.
- Same pattern as the queue store: mutex + atomic index write (temp file + rename).

### History entry (JSON)

```
{
  id, printedAt (ms epoch),
  printer: { name, label },
  requester: { ip, hostname|null, device },   // device = "Android · Chrome" from User-Agent
  settings: { copies, merge, layout: {paper, orientation, marginMm, fit}, options: {<CUPS key>: value} },
  files: [{ name, mime, size, pageCount, pages }],       // originals, in print order; pages = per-file range used
  jobs:  [{ cupsJobId, fileIndexes: [..], pageCount, size }]  // PDFs actually sent
}
```

- `hostname`: best-effort reverse DNS of the client IP via plain `dns.reverse`, short timeout. Failure → null.
  - Verified on the maintainer's host: inside the compose printweb container (host network, resolver 127.0.0.53 = systemd-resolved with MagicDNS) `dns.reverse('100.110.166.80')` → `forge.tail4d84c2.ts.net`.
  - k8s: cluster DNS normally does not forward to MagicDNS, so names are usually null there; README caveat only, no configurable resolver (YAGNI).
- `device`: coarse OS + browser from User-Agent (Android/iOS/Windows/macOS/Linux × Chrome/Firefox/Safari/Edge); unknown → raw-ish fallback "Unknown".
- Printer label is captured at print time (rename later does not rewrite history).

### Print flow

1. Build job PDF(s) as today and send to CUPS.
2. For every job CUPS accepted: its files move into one history entry for this Print press (with the job PDF).
3. Files of a rejected job stay in the queue (with merge off, earlier accepted jobs still move; the error response still reports their job IDs as today).
4. Unticked files stay in the queue.
5. If writing history fails after CUPS accepted the job: the files stay in the queue (nothing is lost) and the response reports the job as printed plus a history error, so the user is not told to retry.

### Image placement (per image file)

Today every image is one PDF page at 1 px = 1 pt and goes through the job-wide fit/margins like any page; with fit off, images print at a meaningless size.

- Each queue entry whose original is an image gets `placement` (default `fit`) and `position` (default `center`), edited in the Files list next to the page range (the range field is hidden for images: they have one page).
- Placement modes, applied inside the printable box (page minus margins, or the grid cell below):
  - **fit** — whole image visible, aspect kept (today's behaviour with fit on).
  - **fill** — covers the box, aspect kept, overflow cropped (clipped, not printed outside the box).
  - **stretch** — fills the box exactly, aspect ignored.
  - **actual** — physical size from the image's DPI (scans print 1:1); no DPI in the file → 300 dpi; larger than the box → cropped.
  - **width** — user-given width in mm (`widthMm`, 10–1000); height follows aspect; larger than the box → cropped.
- Position: **center** or **top-left** (top-left keeps the free paper in one block).
- DPI is read at upload (sharp metadata `density`) and stored in the queue entry (`imageDpi`, null if absent).
- The job-wide "Fit to page" switch keeps applying to document pages only. Margins apply to both.
- Placement/position/widthMm are copied into history `files[]` with the rest of the per-file settings.

### Images per sheet (job-wide)

- New job setting **Images per sheet**: 1 (default), 2, 4.
  - 2 → two cells stacked along the long edge; 4 → 2×2 grid. Small gap between cells (builder's call, ~5 mm).
- Consecutive image files in print order share sheets; a document page breaks the run (the next image starts a new sheet). Each image uses its own placement/position inside its cell.
- Only takes effect within one print job: with merge off every file is its own job, so each image gets its own sheet (UI hints this when merge is off and N > 1).
- Orientation `auto` for a multi-image sheet: portrait for 4, landscape-cells-friendly choice for 2 is the builder's call; explicit orientation is respected.
- Remembered per printer like the other layout settings.

### Print again (reprint A)

- `POST /api/history/:id/reprint` → sends every print job of the entry to the entry's printer with its stored `copies` and `options`.
- Creates a new history entry: same settings/files, `printedAt` = now, requester = current client, `reprintOf: <id>`, new `cupsJobId`s. Files are copied into the new entry (storage is not a concern; entries stay independent, so deleting the old one cannot break the new one).
- Printer no longer exists in CUPS → 400 `invalid_request` (UI says the printer is gone). Partial failure with several print jobs: same rule as Print — the new entry holds only accepted jobs; response reports the error.
- UI: "Print again" button on each card → confirm dialog naming printer and copies.

### CUPS job status

- Each print job (`jobs[]` item) shows a state from CUPS:
  - pending / held → **Queued**
  - processing → **Printing**
  - completed → **Done**
  - canceled → **Canceled**
  - aborted / stopped → **Failed** (+ CUPS state message / reasons when present, e.g. "media-empty")
  - job not found in CUPS (purged; CUPS keeps a limited job history) → **Archived**
- Status is read live from CUPS, not stored: `GET /api/history/status` → `{ "<cupsJobId>": { state, message } }` for all jobs in history, using as few CUPS calls as practical (not one process per job if avoidable).
- CUPS unreachable → status endpoint returns 502 `cups_error`; UI shows the history without states.
- UI polls the status while the History tab is visible (10 s, same as the queue poll), and stops when hidden.

### API

- `DELETE /api/files` — clear the queue → 204.
- `GET /api/history` → `{ entries: [...], totalBytes }`.
- `GET /api/history/:id/files/:n` — original, `Content-Disposition: attachment` with the original filename (RFC 5987 encoded).
- `GET /api/history/:id/jobs/:n` — printed PDF, filename `<date>-<printer>[-n].pdf`.
- `DELETE /api/history/:id` → 204; `DELETE /api/history` → 204.
- `POST /api/history/:id/reprint` → `{ jobIds, historyId }`.
- `GET /api/history/status` → `{ "<cupsJobId>": { state, message } }`.
- Unknown ids / indexes → 404 `not_found`.

### UI

- Phone: tabs `Files | Settings | Preview | History`.
- Desktop: a `Print | History` switch in the top bar; Print shows today's 3 columns, History shows the history list full width.
- Files panel: "Clear all" button (confirm dialog) when the queue is not empty.
- History list: newest first; each card shows time (locale format), printer label, requester (`hostname` or IP, + device), settings summary (copies, two-sided, colour, paper), and download links for each print job (PDF) and each original (its own format) with sizes.
- Header: total size (human-readable) + "Remove all" (confirm dialog). Per-entry delete (confirm).
- After a successful print, the queue refreshes (now without printed files) and History reloads.
- All new strings in en + pl.

### Deployment

- compose: add `HISTORY_DIR=/history` and a named volume `printweb-history:/history`; README documents replacing it with a bind mount to a NAS path.
- k8s: extra volume for `/history` (hostPath like the others, commented NFS example).

## Builder's calls

- One history entry per Print press, even when merge is off (multiple job PDFs in one entry).
- Per-entry delete added (user asked only for remove-all; cheap and expected).
- Reprint copies files into the new entry instead of referencing the old one.
- Image placement is per file (images in one job can differ); images per sheet is job-wide.
- `actual` without DPI assumes 300 dpi.
- How status is read from CUPS (`lpstat` parsing vs `ipptool` from `cups-ipp-utils` vs an IPP library) is the builder's choice, as long as the state mapping above holds.
- `HISTORY_DIR` defaults inside `/data` so single-volume setups keep working.
- Requester = IP + reverse-DNS name + UA device hint (no Tailscale identity headers: printweb is not behind `tailscale serve`).
- History list returned whole (no pagination) — fine for a homelab; revisit if it grows to thousands.

## Left to the builder

- Exact card styling, icons, date formatting details.
- UA parsing details.
- Test strategy (store unit tests + route tests expected, like the existing ones).
