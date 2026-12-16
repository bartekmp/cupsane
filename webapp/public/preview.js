import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

// Canvas pixel width. The preview panel may be hidden (phone tabs) and report
// zero width, so render at a fixed, readable resolution and let CSS scale it.
const MIN_RENDER_WIDTH = 700;
const MAX_RENDER_WIDTH = 1600;

function renderWidth(container) {
  const cssWidth = Math.max(container.clientWidth, MIN_RENDER_WIDTH);
  return Math.min(cssWidth * window.devicePixelRatio, MAX_RENDER_WIDTH);
}

// Renders every page of `pdfData` into `container`. `isCurrent()` is checked
// between pages so a newer preview can cancel this one; the old pages stay
// visible until the new set is complete, which avoids flicker.
export async function renderPdf(container, pdfData, { isCurrent }) {
  const loadingTask = pdfjsLib.getDocument({ data: pdfData });
  const doc = await loadingTask.promise;
  try {
    const width = renderWidth(container);
    const figures = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      if (!isCurrent()) {
        return;
      }
      const page = await doc.getPage(pageNumber);
      const scale = width / page.getViewport({ scale: 1 }).width;
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await page.render({ canvas, viewport }).promise;

      const caption = document.createElement('figcaption');
      caption.textContent = `${pageNumber} / ${doc.numPages}`;
      const figure = document.createElement('figure');
      figure.append(canvas, caption);
      figures.push(figure);
    }
    if (isCurrent()) {
      container.replaceChildren(...figures);
    }
  } finally {
    loadingTask.destroy();
  }
}
