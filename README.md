# cupsane

[![print](https://img.shields.io/docker/v/bartekmp/cupsane-print?label=cupsane-print&logo=docker)](https://hub.docker.com/r/bartekmp/cupsane-print)
[![scan](https://img.shields.io/docker/v/bartekmp/cupsane-scan?label=cupsane-scan&logo=docker)](https://hub.docker.com/r/bartekmp/cupsane-scan)
[![webapp](https://img.shields.io/docker/v/bartekmp/cupsane-webapp?label=cupsane-webapp&logo=docker)](https://hub.docker.com/r/bartekmp/cupsane-webapp)
[![GitHub Container Registry](https://img.shields.io/badge/ghcr.io-bartekmp%2Fcupsane--*-blue?logo=github)](https://github.com/bartekmp?tab=packages&repo_name=cupsane)
[![Build](https://github.com/bartekmp/cupsane/actions/workflows/build-and-push.yml/badge.svg)](https://github.com/bartekmp/cupsane/actions/workflows/build-and-push.yml)

Self-hosted printing and scanning for the LAN, split into three images. Run only what you need.

> **Disclaimer:** cupsane is meant for private, homelab use only. It has no authentication or hardening for untrusted networks. Do not expose it to the internet.

## Components

| Component | Image | Ports (compose / k8s hostPort) | What it does |
|-----------|-------|--------------------------------|--------------|
| print | `bartekmp/cupsane-print` | 631 / 8631 | CUPS print server (cups-filters, HPLIP, gutenprint, driverless IPP) |
| scan | `bartekmp/cupsane-scan` | 6566 / 6566 | SANE + saned only (owns the USB scanner) |
| webapp | `bartekmp/cupsane-webapp` | 8633 / 8633 | Web UI: print documents via CUPS, scan via saned |

Images are also published as `ghcr.io/bartekmp/cupsane-{print,scan,webapp}`. webapp also has `ocr` / `<version>-ocr` tags with tesseract (searchable PDF and text scan formats).
To use it, set `image: bartekmp/cupsane-webapp:ocr` for webapp in `docker-compose.yml` or `k8s/webapp.yaml`.

## Quick start (Docker Compose)

All services use host networking. Pick profiles:

```bash
docker compose --profile print up -d                                     # print only
docker compose --profile scan up -d                                      # scan only
docker compose --profile print --profile webapp up -d                  # print + web UI
docker compose --profile all up -d                                       # everything
```

- CUPS: `http://<host>:631`
- webapp: `http://<host>:8633`

CUPS data goes to `./storage/`. webapp uses the named volumes `webapp-data` and `webapp-scans` (Scans library, `/scans`). For a bind mount instead (container runs as uid 1000):

```bash
mkdir -p ./storage/webapp && sudo chown 1000:1000 ./storage/webapp
# then in docker-compose.yml: - ./storage/webapp:/data
```

Print history lives on its own named volume `webapp-history` (`/history`). To keep it on a NAS, bind-mount an NFS/SMB mount owned by uid 1000:

```bash
sudo chown 1000:1000 /mnt/nas/webapp-history
# then in docker-compose.yml: - /mnt/nas/webapp-history:/history
```

## Adding a network printer (driverless)

```bash
docker compose exec print lpadmin -p <name> -E -v ipp://<printer-ip>/ipp/print -m everywhere
```

## USB printers

`print` runs unprivileged by default, so it only sees network printers. For a USB printer, set `PRINT_USB=true` (in the shell or a `.env` file next to `docker-compose.yml`):

```bash
PRINT_USB=true docker compose --profile print up -d
docker compose exec print lpinfo -v | grep usb
```

On k8s, uncomment the `privileged` + `usb-bus` blocks in `k8s/print.yaml`.

## webapp environment

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8633` | HTTP port |
| `CUPS_SERVER` | `localhost:631` | CUPS server (`host:port`) |
| `DATA_DIR` | `/data` | Uploads and converted PDFs |
| `RETENTION_HOURS` | `72` | Queued files older than this are deleted |
| `HISTORY_DIR` | `<DATA_DIR>/history` | Printed files (History). Never expires; delete in the UI |
| `MAX_UPLOAD_MB` | `50` | Max size per uploaded file |
| `SOFFICE_TIMEOUT_MS` | `120000` | LibreOffice conversion timeout |
| `MODULES` | `print` | Enabled modules, comma list of `print`, `scan` (compose/k8s set `print,scan`) |
| `SANE_HOST` | `localhost` | saned host (port fixed at 6566) |
| `SCANS_DIR` | `<DATA_DIR>/scans` | Saved scans (Scans library) |
| `OCR_LANG` | `pol+eng` | tesseract languages (`ocr` image only) |

Printing moves files from the queue to History, where they can be printed again.

- Network (IPP) printers can be added by IP/hostname and removed from the UI. The wizard can also discover printers over mDNS (needs host networking).
- The Print view shows a job progress strip.

## Two hostnames

To reach the app as `print.example.com` and `scan.example.com`, point both at the same upstream and tell it the starting module (Caddyfile):

```
print.example.com {
	request_header X-Cupsane-Start print
	reverse_proxy nas:8633
}
scan.example.com {
	request_header X-Cupsane-Start scan
	reverse_proxy nas:8633
}
```

Both hostnames reach the whole app; the header only picks the starting module (a module disabled via `MODULES` is not reachable). `/print` and `/scan` also work directly as paths.

## Scanning

The `scan` container only runs saned on port 6566. webapp (`MODULES=print,scan`) reaches it via the SANE `net` backend at `SANE_HOST`; it never touches USB.

- `SANE_FORCE_HPAIO_ONLY` (default `1`): hpaio-only SANE config for fast detection.
- `scan/saned.conf` must allow the webapp host. `localhost` is always allowed (host networking, the default).
- On a bridge network saned also opens a random data port per scan. Pin it with `data_portrange = 10000 - 10100` in `saned.conf` and publish that range with 6566.

## Kubernetes

One Deployment + Service per component in `k8s/`. `scan` is pinned to node `workstation` (edit `nodeSelector`). Both `scan` and webapp (same node) use `hostNetwork: true` (saned opens a random data port per scan); webapp reaches saned at `localhost`, CUPS via the `cupsane-print:8631` Service.

```bash
sudo mkdir -p /opt/cupsd-data/{config,cache,spool} /opt/webapp-data /opt/webapp-history /opt/webapp-scans
sudo chown 1000:1000 /opt/webapp-data /opt/webapp-history /opt/webapp-scans
kubectl apply -f k8s/print.yaml -f k8s/webapp.yaml   # and/or k8s/scan.yaml
```

For history on a NAS, swap the `history` hostPath for the commented `nfs` volume in `k8s/webapp.yaml`. On k8s, requester hostnames usually show as IPs: cluster DNS doesn't reach Tailscale MagicDNS.

## Caveats

- A USB all-in-one used for both printing (`PRINT_USB=true`) and scanning may hit "Device busy". Untested. Scan-only use is fine: CUPS only opens the device when a USB queue prints.

## Deprecating v1

v1 (the single `bartekmp/cupsane` image with CUPS, saned and scanservjs) is deprecated: it is no longer built, updated or supported. Its code stays on the [`v1` branch](../../tree/v1) and the old images stay on Docker Hub and GHCR as they are. Use v2: `cupsane-print`, `cupsane-scan` and `cupsane-webapp`.

## Migrating from v1

The monolithic `cupsane:v1` image is no longer built.

1. Stop the old `cupsd` compose service / `cupsane` Deployment.
2. Compose: use the new `docker-compose.yml` with `--profile print --profile scan --profile webapp`. `./storage/cups-*` paths are unchanged.
3. k8s: `kubectl delete deployment,service cupsane`, then apply `k8s/print.yaml`, `k8s/scan.yaml` and `k8s/webapp.yaml` (same `/opt/cupsd-data` paths).
4. Scanning moved from scanservjs (port 8081) into the webapp (port 8633).

## License

See LICENSE.
