import {
  PDFDocument,
  degrees,
  pushGraphicsState,
  popGraphicsState,
  rectangle,
  clip,
  endPath,
} from 'pdf-lib';

export const PAPER_SIZES = {
  A3: [842, 1191],
  A4: [595, 842],
  A5: [420, 595],
  B5: [499, 709],
  Letter: [612, 792],
  Legal: [612, 1008],
};

const POINTS_PER_MM = 72 / 25.4;
const SHEET_GAP_MM = 5;
const DEFAULT_IMAGE_DPI = 300;
const DEFAULT_IMAGE_WIDTH_MM = 100;

export class RangeSpecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RangeSpecError';
  }
}

function parsePageNumber(text, token, pageCount) {
  if (!/^\d+$/.test(text)) {
    throw new RangeSpecError(`invalid page range token "${token}"`);
  }
  const page = Number(text);
  if (page < 1 || page > pageCount) {
    throw new RangeSpecError(
      `page out of range in "${token}" (document has ${pageCount} pages)`,
    );
  }
  return page;
}

// Parses "1-3,5" into 0-based page indices, keeping order and duplicates.
// An empty spec selects all pages.
export function parsePageRanges(spec, pageCount) {
  if (spec.trim() === '') {
    return Array.from({ length: pageCount }, (_, i) => i);
  }

  const indices = [];
  for (const rawToken of spec.split(',')) {
    const token = rawToken.trim();
    const parts = token.split('-').map((part) => part.trim());

    if (parts.length === 1) {
      indices.push(parsePageNumber(parts[0], token, pageCount) - 1);
    } else if (parts.length === 2) {
      const start = parsePageNumber(parts[0], token, pageCount);
      const end = parsePageNumber(parts[1], token, pageCount);
      if (start > end) {
        throw new RangeSpecError(`descending page range "${token}"`);
      }
      for (let page = start; page <= end; page++) {
        indices.push(page - 1);
      }
    } else {
      throw new RangeSpecError(`invalid page range token "${token}"`);
    }
  }
  return indices;
}

// `auto` follows the content: landscape when it is wider than tall.
function isLandscape(layout, contentW, contentH) {
  if (layout.orientation === 'landscape') {
    return true;
  }
  if (layout.orientation === 'auto') {
    return contentW > contentH;
  }
  return false;
}

function pageSize(layout, landscape) {
  const [paperW, paperH] = PAPER_SIZES[layout.paper] ?? PAPER_SIZES.A4;
  return landscape ? [paperH, paperW] : [paperW, paperH];
}

// Where to draw a srcW x srcH page on the output paper.
// x, y = lower-left corner of the drawn content, in PDF points.
export function computePlacement(srcW, srcH, layout) {
  const landscape = isLandscape(layout, srcW, srcH);
  const [pageW, pageH] = pageSize(layout, landscape);

  const margin = layout.marginMm * POINTS_PER_MM;
  const boxW = pageW - 2 * margin;
  const boxH = pageH - 2 * margin;

  const fitScale = Math.min(boxW / srcW, boxH / srcH);
  const scale = layout.fit ? fitScale : Math.min(1, fitScale);

  const x = margin + (boxW - srcW * scale) / 2;
  const y = margin + (boxH - srcH * scale) / 2;
  return { pageW, pageH, x, y, scale };
}

// Where to draw an imgW x imgH image (1 px = 1 pt) inside box, per its placement settings.
// clip is true when the drawn rect extends past the box.
export function placeImage(imgW, imgH, box, image) {
  let width;
  let height;
  if (image.placement === 'fill') {
    const scale = Math.max(box.width / imgW, box.height / imgH);
    width = imgW * scale;
    height = imgH * scale;
  } else if (image.placement === 'stretch') {
    width = box.width;
    height = box.height;
  } else if (image.placement === 'actual') {
    const dpi = image.dpi ?? DEFAULT_IMAGE_DPI;
    width = (imgW * 72) / dpi;
    height = (imgH * 72) / dpi;
  } else if (image.placement === 'width') {
    const widthMm = image.widthMm ?? DEFAULT_IMAGE_WIDTH_MM;
    width = widthMm * POINTS_PER_MM;
    height = (imgH * width) / imgW;
  } else {
    const scale = Math.min(box.width / imgW, box.height / imgH);
    width = imgW * scale;
    height = imgH * scale;
  }

  let x;
  let y;
  if (image.position === 'top-left') {
    x = box.x;
    y = box.y + box.height - height;
  } else {
    x = box.x + (box.width - width) / 2;
    y = box.y + (box.height - height) / 2;
  }

  const epsilon = 1e-9;
  const clip = width > box.width + epsilon || height > box.height + epsilon;
  return { x, y, width, height, clip };
}

// Splits the margin box of a page into count cells (1, 2 or 4), top row first, left to right.
export function sheetCells(pageW, pageH, marginPt, count) {
  const box = {
    x: marginPt,
    y: marginPt,
    width: pageW - 2 * marginPt,
    height: pageH - 2 * marginPt,
  };
  if (count === 1) {
    return [box];
  }

  const gap = SHEET_GAP_MM * POINTS_PER_MM;
  let columns = 2;
  let rows = 2;
  if (count === 2) {
    const tall = box.height >= box.width;
    columns = tall ? 1 : 2;
    rows = tall ? 2 : 1;
  }
  const cellW = (box.width - gap * (columns - 1)) / columns;
  const cellH = (box.height - gap * (rows - 1)) / rows;

  const cells = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      cells.push({
        x: box.x + column * (cellW + gap),
        y: box.y + (rows - 1 - row) * (cellH + gap),
        width: cellW,
        height: cellH,
      });
    }
  }
  return cells;
}

// Draws an embedded page so it appears as the viewer shows it, honoring /Rotate.
// pdf-lib rotates counter-clockwise around the draw origin, /Rotate is clockwise,
// so the origin is shifted to keep the rotated content at (x, y).
function drawRotated(outPage, embedded, rotation, placement, visualW, visualH) {
  const { x, y, scale } = placement;
  const drawnW = visualW * scale;
  const drawnH = visualH * scale;

  let originX = x;
  let originY = y;
  if (rotation === 90) {
    originY = y + drawnH;
  } else if (rotation === 180) {
    originX = x + drawnW;
    originY = y + drawnH;
  } else if (rotation === 270) {
    originX = x + drawnW;
  }

  outPage.drawPage(embedded, {
    x: originX,
    y: originY,
    xScale: scale,
    yScale: scale,
    rotate: degrees(-rotation),
  });
}

function normalizedRotation(page) {
  const angle = page.getRotation().angle % 360;
  return angle < 0 ? angle + 360 : angle;
}

async function drawImage(out, outPage, srcPage, box, image) {
  // pdf-lib cannot embed a page without a content stream; it is blank anyway.
  if (srcPage.node.Contents() === undefined) {
    return;
  }
  const { width: imgW, height: imgH } = srcPage.getSize();
  const placed = placeImage(imgW, imgH, box, image);
  const embedded = await out.embedPage(srcPage);

  if (placed.clip) {
    outPage.pushOperators(
      pushGraphicsState(),
      rectangle(box.x, box.y, box.width, box.height),
      clip(),
      endPath(),
    );
  }
  outPage.drawPage(embedded, {
    x: placed.x,
    y: placed.y,
    xScale: placed.width / imgW,
    yScale: placed.height / imgH,
  });
  if (placed.clip) {
    outPage.pushOperators(popGraphicsState());
  }
}

async function addDocumentPage(out, srcPage, layout) {
  const { width, height } = srcPage.getSize();
  const rotation = normalizedRotation(srcPage);
  const sideways = rotation === 90 || rotation === 270;
  const visualW = sideways ? height : width;
  const visualH = sideways ? width : height;

  const placement = computePlacement(visualW, visualH, layout);
  const outPage = out.addPage([placement.pageW, placement.pageH]);

  // pdf-lib cannot embed a page without a content stream; it is blank anyway.
  if (srcPage.node.Contents() === undefined) {
    return;
  }
  const embedded = await out.embedPage(srcPage);
  drawRotated(outPage, embedded, rotation, placement, visualW, visualH);
}

// One image per page, oriented like a document page.
async function addSingleImagePage(out, srcPage, image, layout) {
  const { width, height } = srcPage.getSize();
  const landscape = isLandscape(layout, width, height);
  const [pageW, pageH] = pageSize(layout, landscape);
  const outPage = out.addPage([pageW, pageH]);
  const [box] = sheetCells(pageW, pageH, layout.marginMm * POINTS_PER_MM, 1);
  await drawImage(out, outPage, srcPage, box, image);
}

// Builds the job PDF used for both preview and printing.
// Image sources ignore layout.fit and follow their own placement settings;
// with imagesPerSheet > 1, consecutive images share a page until a document page.
export async function buildJobPdf(sources, layout) {
  const out = await PDFDocument.create();
  const imagesPerSheet = layout.imagesPerSheet ?? 1;
  const marginPt = layout.marginMm * POINTS_PER_MM;

  // The page currently being filled with images, and its free cells.
  let sheetPage = null;
  let freeCells = [];

  for (const source of sources) {
    const srcDoc = await PDFDocument.load(source.pdf);
    const srcPages = srcDoc.getPages();
    const indices = parsePageRanges(source.pages, srcPages.length);

    for (const index of indices) {
      const srcPage = srcPages[index];

      if (!source.image) {
        sheetPage = null;
        freeCells = [];
        await addDocumentPage(out, srcPage, layout);
      } else if (imagesPerSheet === 1) {
        await addSingleImagePage(out, srcPage, source.image, layout);
      } else {
        if (freeCells.length === 0) {
          const [pageW, pageH] = pageSize(layout, layout.orientation === 'landscape');
          sheetPage = out.addPage([pageW, pageH]);
          freeCells = sheetCells(pageW, pageH, marginPt, imagesPerSheet);
        }
        const box = freeCells.shift();
        await drawImage(out, sheetPage, srcPage, box, source.image);
      }
    }
  }

  return Buffer.from(await out.save());
}
