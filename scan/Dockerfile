# HPLIP 3.26.6+ breaks LEDM scanners over USB ("Error during device I/O"): upstream bug
# https://bugs.launchpad.net/hplip/+bug/2172090 (http_read counts bytes twice). Build Alpine's hplip
# with the one-line upstream fix (hplip/fix-ledm-http-read-double-count.patch) until a fixed release lands.
FROM alpine:edge@sha256:2dea97a48e36f00d50cb2bb9dda99384da355affd1e2041e85dcf20321d9cc83 AS hplip-build
RUN apk add --no-cache alpine-sdk sudo && \
    adduser -D builder && addgroup builder abuild && \
    echo "builder ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/builder
USER builder
WORKDIR /home/builder/hplip
COPY --chown=builder hplip/ ./
RUN abuild-keygen -a -n -i -q && \
    abuild -r

FROM alpine:edge@sha256:2dea97a48e36f00d50cb2bb9dda99384da355affd1e2041e85dcf20321d9cc83
COPY --from=hplip-build /home/builder/.local/share/abuild/builder/x86_64/hplip-3*.apk /home/builder/.local/share/abuild/builder/x86_64/hplip-libs-*.apk /home/builder/.local/share/abuild/builder/x86_64/sane-backend-hpaio-*.apk /apks/
RUN echo 'https://dl-cdn.alpinelinux.org/alpine/edge/community' >> /etc/apk/repositories && \
    apk update && apk --no-cache add \
    curl py3-reportlab libjpeg-turbo net-snmp libusb py3-dbus python3 \
    sane sane-backends sane-airscan && \
    apk --no-cache add --allow-untrusted /apks/*.apk && rm -rf /apks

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
