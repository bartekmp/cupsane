#!/bin/sh
set -e

# If /etc/cups is empty due to bind mount, seed a default cupsd.conf
if [ -d /etc/cups ] && [ -z "$(ls -A /etc/cups 2>/dev/null)" ] && [ -f /opt/defaults/cupsd.conf ]; then
	cp /opt/defaults/cupsd.conf /etc/cups/cupsd.conf
fi

exec /usr/sbin/cupsd -f
