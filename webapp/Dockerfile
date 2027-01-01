FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        cups-client cups-ipp-utils \
        sane-utils \
        libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
        fonts-dejavu fonts-liberation \
        qpdf \
        tini && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Test stage: full dev install and test suite (built in CI).
FROM base AS test
RUN apt-get update && \
    apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-pol tesseract-ocr-eng && \
    rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN chown -R node:node /app
USER node
RUN npm test

FROM base
# WITH_OCR=1 adds tesseract for the searchable PDF / text scan formats.
ARG WITH_OCR=0
RUN if [ "$WITH_OCR" = "1" ]; then \
        apt-get update && \
        apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-pol tesseract-ocr-eng && \
        rm -rf /var/lib/apt/lists/*; \
    fi
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

# A fresh named volume inherits this ownership, so the node user can write to it.
RUN mkdir /data /history /scans && chown node:node /data /history /scans
VOLUME /data
VOLUME /history
VOLUME /scans

USER node
EXPOSE 8633
# tini as PID 1 reaps orphaned soffice children killed on timeout.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js"]
