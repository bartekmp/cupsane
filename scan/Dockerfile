# hplip 3.26.6+ fails to open the Deskjet 3510 over USB ("Error during device I/O"); 3.26.4 works.
# Alpine keeps only the newest package, so take the 3.26.4 libraries from the v1 image (pinned by digest).
FROM ghcr.io/bartekmp/cupsane@sha256:f9b7ebd62d597b4d56b1e39eedfa34c633944981bfa1eb87a66349846539a42c AS hplip-3.26.4

FROM alpine:edge

RUN echo 'https://dl-cdn.alpinelinux.org/alpine/edge/community' >> /etc/apk/repositories && \
    echo '@testing https://dl-cdn.alpinelinux.org/alpine/edge/testing' >> /etc/apk/repositories && \
    apk update && apk --no-cache add \
    curl py3-reportlab libjpeg-turbo net-snmp libusb py3-dbus python3 \
    sane sane-backends sane-airscan \
    hplip sane-backend-hpaio

# Overwrite the hplip libraries and the SANE backend with the 3.26.4 ones.
COPY --from=hplip-3.26.4 /usr/lib/libhp*.so* /usr/lib/
COPY --from=hplip-3.26.4 /usr/lib/sane/libsane-hpaio.so* /usr/lib/sane/
COPY --from=hplip-3.26.4 /usr/share/hplip/data/models/models.dat /usr/share/hplip/data/models/models.dat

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
