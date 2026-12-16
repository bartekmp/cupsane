#!/bin/sh
set -e

# Ensure runtime directory for saned exists
mkdir -p /run/saned || true

# If /etc/sane.d is present and saned.conf missing (or empty), seed it
if [ -d /etc/sane.d ] && [ ! -s /etc/sane.d/saned.conf ] && [ -f /opt/defaults/saned.conf ]; then
	cp /opt/defaults/saned.conf /etc/sane.d/saned.conf
fi

# Optionally force minimal SANE config (hpaio-only) for saned to speed up detection
if [ "${SANE_FORCE_HPAIO_ONLY:-1}" = "1" ] && [ -d /etc/sane.only-hpaio ]; then
	export SANE_CONFIG_DIR=/etc/sane.only-hpaio
	echo "[entrypoint] saned using minimal SANE config at $SANE_CONFIG_DIR (hpaio only)" >&2
fi

# saned owns the USB scanner; webapp reaches it via the SANE net backend on port 6566
echo "[entrypoint] Starting saned on port 6566" >&2
exec /usr/sbin/saned -l -e
