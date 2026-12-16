# The Deskjet 3510 only works with the HPLIP 3.26.4 stack of the v1 image: hplip 3.26.6+ fails with
# "Error during device I/O", and 3.26.4 libraries on a newer alpine:edge broke it too (rebuilt sane,
# dbus and cups packages). So the whole v1 image, pinned by digest, is the base and nothing floats.
# It is an old, never-updated base; use it on a trusted LAN only.
FROM ghcr.io/bartekmp/cupsane@sha256:f9b7ebd62d597b4d56b1e39eedfa34c633944981bfa1eb87a66349846539a42c

RUN mkdir -p /run/saned && \
    # Ensure essential SANE backends are enabled
    sed -i \
        -e 's/^#\s*hpaio\s*$/hpaio/' \
        -e 's/^#\s*airscan\s*$/airscan/' \
        /etc/sane.d/dll.conf && \
        (grep -qx 'hpaio' /etc/sane.d/dll.conf || echo 'hpaio' >> /etc/sane.d/dll.conf) && \
        (grep -qx 'airscan' /etc/sane.d/dll.conf || echo 'airscan' >> /etc/sane.d/dll.conf) && \
        echo 'usb' > /etc/sane.d/hpaio.conf && \
    # Create a minimal SANE config dir that only loads hpaio (to avoid long scans)
    mkdir -p /etc/sane.only-hpaio && \
    printf "hpaio\n" > /etc/sane.only-hpaio/dll.conf && \
    printf "usb\n" > /etc/sane.only-hpaio/hpaio.conf && \
    # saned reads saned.conf from SANE_CONFIG_DIR too
    ln -s /etc/sane.d/saned.conf /etc/sane.only-hpaio/saned.conf

EXPOSE 6566

COPY saned.conf /etc/sane.d/saned.conf

# Keep a default copy to seed mounted volumes at runtime
RUN mkdir -p /opt/defaults && \
    cp /etc/sane.d/saned.conf /opt/defaults/saned.conf

COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh

CMD ["/entrypoint.sh"]
