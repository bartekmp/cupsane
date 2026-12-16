# cupsane: modular split + printweb — design

## Intent

Replace unreliable mobile print apps and flaky Wi-Fi printing with a self-hosted web UI that prints through CUPS.
At the same time, make cupsane modular so users deploy only what they need (print, scan, or both) and do not maintain the rest.

## Goals

- Split the monolithic image into three independently deployable images.
- New **printweb** service: upload files, select/reorder/merge, set print options, see an accurate preview, pick a printer, print.
- Responsive UI: usable on phone (touch) and laptop.

## Non-goals

- Authentication / multi-user (homelab LAN only, no login).
- Job accounting, quotas, history beyond what CUPS shows.
- Backwards compatibility with the monolithic `bartekmp/cupsane` image (project has ~3 stars; breaking change accepted).
- Long-term archive of uploads (only retention-window storage).

## Anti-goals

- Preview that differs from what is actually printed.
- Scanner-only users forced to pull LibreOffice/CUPS, or print-only users forced to pull SANE.

## Constraints

- Maintainer's setup: network-only printer (IPP, 192.168.0.27) for printing; a separate USB HP all-in-one used **only for scanning**. So `print` needs no USB access, `scan` owns the USB device exclusively.
- USB printers are supported (decided by user): `print` runs unprivileged without USB by default; USB printing is enabled with `docker-compose.usb-print.yml` override (privileged + `/dev/bus/usb` + dbus) or the commented USB block in `k8s/print.yaml`. CUPS's usb backend only opens a device when a queue for it prints, so a scan-only USB all-in-one stays free unless a print queue is created for it.
- Known risk (README caveat): a USB all-in-one used for both printing and scanning across the two containers may hit "Device busy". Not tested.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Separate images + compose profiles | 3 images in CI; but users pull/update only what they run, heavy LibreOffice isolated |
| B | One image, env toggles | Simplest CI; everyone pulls ~1 GB+ and carries CVE surface of unused parts |
| C | Hybrid: toggled core + separate printweb | Scanner-only users still carry CUPS/HPLIP |

A picked by user: low adoption makes the breaking split cheap, and it's the only option that fully meets "don't maintain what you don't want".

## Architecture

Monorepo, three images, one subdirectory each:

```
print/      -> cupsane-print     CUPS + cups-filters + HPLIP + gutenprint
scan/       -> cupsane-scan      SANE + hpaio/airscan + saned + scanservjs
printweb/   -> cupsane-printweb  Node app + LibreOffice headless
```

Published to Docker Hub and GHCR as `bartekmp/cupsane-{print,scan,printweb}` and `ghcr.io/bartekmp/cupsane-{print,scan,printweb}`.

### print
- Current CUPS parts of Dockerfile/entrypoint, `config/cupsd.conf`.
- Entrypoint: seed `cupsd.conf` if `/etc/cups` empty, `exec cupsd -f`.
- Ports: 631 (host 8631). Not privileged, no USB mount by default; opt-in override for USB printers.
- Network printers: driverless via IPP Everywhere (`lpadmin -m everywhere`); README documents this.

### scan
- Current SANE/saned/scanservjs parts. saned as background, scanservjs in foreground (it becomes PID 1 replacement via `exec`).
- Ports: 6566 (saned), 8081 (host 8632). Privileged + USB.

### printweb
- **Backend:** Node + Fastify.
- **Talks to CUPS** via env `CUPS_SERVER` (e.g. `localhost:631` or `cupsane-print:631`) using CUPS client CLI (`lpstat`, `lpoptions`, `lp`) installed in the image. No local cupsd.
- **Printer discovery:** list CUPS queues (`lpstat -e`), plus driverless IPP printers CUPS can see. Default selection = CUPS default printer.
- **Per-printer options:** read from CUPS (`lpoptions -p <printer> -l`) so UI shows only what the printer supports (duplex, color, quality, media, trays).
- **Pipeline (server-side, single source of truth):**
  1. Upload → convert each file to PDF:
     - PDF: as-is
     - Images (jpg/png/webp/heic if feasible/tiff/gif): to PDF page (fit to page)
     - DOC/DOCX/ODT/RTF/TXT/XLS(X)/ODS/PPT(X)/ODP and other office formats: LibreOffice headless `--convert-to pdf`
  2. User selects files + order; build job PDF with **pdf-lib**: concatenate selected files in order, apply per-file page ranges, margins (scale content into reduced printable area), N-up if added later.
  3. Preview renders **that exact job PDF** with **pdf.js**.
  4. Print sends the same PDF via `lp -d <printer> -o <cups options>` for printer-side options (sides, color mode, print-quality, copies, media).
- **Options exposed (v1):** copies, page ranges, duplex (off / long edge / short edge), color/B&W, quality, paper size, orientation, margins, fit-to-page, merge-into-one-job vs separate jobs.
- **File list is shared** across all browsers/devices (decided by user): upload on laptop, print from phone.
- **Storage:** uploads (originals + converted PDFs + small JSON metadata: name, order, selected, per-file page range) live on a mounted volume (`/data`). Files are kept after printing so they can be reprinted. Retention: files older than `RETENTION_HOURS` (env, default 72) are deleted by a periodic sweep; manual delete in UI.
- **Page ranges are per file** (decided by user); copies, duplex, color, quality, paper, margins are job-wide.
- **Ports:** 8080 (host 8633).
- **Limits:** max upload size configurable via env (default 50 MB/file).

### UI
- Plain responsive SPA served by Fastify, no bundler.
- **Material Design 3** look (decided by user). Builder's call: Beer CSS (MD3 CSS framework, no build step) + Material Symbols font, both self-hosted from npm (no CDN — LAN use).
- **Languages: Polish and English** (decided by user). Strings in `public/i18n/{en,pl}.json`; initial language from `navigator.language` (`pl*` → pl, else en), switch in top bar, saved in `localStorage`. API errors carry a stable `code` the UI translates; raw CUPS stderr shown as detail.
- Laptop: 3 columns — files | settings | preview.
- Phone: stacked steps — Files → Settings → Preview (full-screen) → Print, with sticky Print button.

```
Laptop
+-------------+--------------+----------------------+
| Files       | Printer [v]  |  Preview (pdf.js)    |
| [x] a.pdf ≡ | Copies  [1]  |  page 1 / 7          |
| [x] b.docx≡ | Duplex  [LE] |                      |
| [ ] c.jpg ≡ | Color   [BW] |                      |
| + Upload    | Pages [1-3]  |                      |
| [x] Merge   | Margins ...  |        [ Print ]     |
+-------------+--------------+----------------------+
```

### Deployment
- `docker-compose.yml` with profiles `print`, `scan`, `printweb`. Example: `docker compose --profile print --profile printweb up -d`.
- k8s: one Deployment + Service per component (`k8s/print.yaml`, `k8s/scan.yaml`, `k8s/printweb.yaml`).

### CI
- Existing workflow becomes a matrix over `[print, scan, printweb]`; single version tag shared by all three.
- PRs: build only. main: build + push all three.

## Builder's calls (not decided by user)

- Node + Fastify, pdf-lib, pdf.js, LibreOffice headless.
- Image names `cupsane-{print,scan,printweb}`; old `cupsane` image stops being published (README migration note).
- Host ports 8631/6566/8632 kept, printweb on 8633.
- Retention default 72 h.
- Base image for printweb: Debian slim (LibreOffice on Alpine is less reliable) — builder may revisit.
- Networking: all compose services keep `network_mode: host` (mDNS/driverless discovery needs it). Print image gets avahi. printweb default `CUPS_SERVER=localhost:631`; overridable for split hosts/k8s.
- Option split, to keep preview == print:
  - Baked into job PDF by pdf-lib (visible in preview): paper size, orientation, margins, fit-to-page, page ranges, merge order.
  - Passed to CUPS (`lp -o`): copies, duplex, quality, color mode, paper — using the printer's own PPD option keys read from `lpoptions -l` (e.g. `Duplex`, `ColorModel`, `cupsPrintQuality`, `PageSize`).
  - B&W preview simulated with grayscale CSS filter on the pdf.js canvas.

## Left to the builder

- Exact UI styling and component structure.
- Image conversion library choice (e.g. sharp vs ImageMagick).
- Test strategy details (pipeline unit tests on sample files are expected).
