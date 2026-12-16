# webapp: add-printer wizard and print job progress — design

## Intent

On TrueNAS the container has no mDNS, so the Brother was not discovered and had to be added with `lpadmin` by hand.
After Print, the files vanish and a snackbar flashes: the user cannot tell whether the job is processed.

## Goals

- Add a printer by IP/hostname from the UI; remove a printer from the UI.
- After Print, show each job's progress in a non-blocking way, visible from every tab and module until dismissed.

## Non-goals

- Network discovery (mDNS/avahi); needs dbus the NAS container lacks.
- Driver choice UI: queues are driverless (`-m everywhere`).
- Server-side dismissal, job cancel/reprint changes, auth.

## Anti-goals

- A modal that blocks the app.
- A failed or finished job vanishing before the user saw it.
- A fake percentage when the printer reports no page counts.

## Decided by user

- Progress = Approach A: a "Jobs" strip above the Preview; one card per job (document name, state, progress bar); done/failed cards stay until dismissed with ✕; a badge with the active-job count on the Print switch.
- Dismissal is remembered per browser (localStorage).
- Wizard: IP/hostname dialog; probe the printer, show the detected model, confirm name, Add. Also USB printers CUPS can see locally, and Remove.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Strip above Preview, badge on switch | Non-blocking, no new storage; reuses History job tracking |
| B | Modal | Simplest, blocks the app |
| C | Progress replaces Preview | Cannot prepare the next document; awkward on phone |

## Design

### Job progress

- Source: the job tracking History already does (states `queued`, `printing`, `done`, `failed`, `canceled`), polled while any job is active.
- Bar: pages done / total when CUPS reports them (`job-impressions-completed`); otherwise indeterminate with a state label.
- The strip shows active jobs and finished ones not yet dismissed; hidden when empty.
- Print module only; the badge shows on the Print switch while other views are open.

### Add printer

- New API: probe an address (IPP get-printer-attributes on `ipp://<host>/ipp/print`), create a queue (`lpadmin -p <name> -E -v <uri> -m everywhere`), remove a queue, list local USB devices.
- Name: validated like existing printer names; label via the existing rename.
- Errors in the existing `{ code, message }` shape; unreachable address says so.

## Builder's calls

- Probe path `/ipp/print`; fall back to `/ipp/` if it fails.
- First task: verify CUPS lets the webapp's user create queues without a password (rename already works through `lpadmin`); if not, adjust `print/cupsd.conf`.

## Left to the builder

- Card styling, icons, polling interval, i18n strings (PL + EN), exact USB listing source (`lpinfo -v`).
