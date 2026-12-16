FROM alpine:edge

RUN echo 'https://dl-cdn.alpinelinux.org/alpine/edge/community' >> /etc/apk/repositories && \
    echo '@testing https://dl-cdn.alpinelinux.org/alpine/edge/testing' >> /etc/apk/repositories && \
    apk update && apk --no-cache add \
    cups cups-filters cups-pdf@testing ghostscript gutenprint \
    hplip avahi-libs libusb py3-dbus

EXPOSE 631

COPY --chown=root:lp cupsd.conf /etc/cups/cupsd.conf

# Keep a default copy to seed mounted volumes at runtime
RUN mkdir -p /opt/defaults && \
    cp /etc/cups/cupsd.conf /opt/defaults/cupsd.conf

COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh

CMD ["/entrypoint.sh"]
