import { getDocument, GlobalWorkerOptions } from "./vendor/pdfjs/build/pdf.min.mjs";

const asset = (path) => new URL(`./vendor/pdfjs/${path}`, import.meta.url).href;
GlobalWorkerOptions.workerSrc = asset("build/pdf.worker.min.mjs");

export async function renderPdfCanvas(url, progress, targetScale = 2) {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) throw new Error(`Could not open the PDF (HTTP ${response.status}).`);
  const task = getDocument({
    data: new Uint8Array(await response.arrayBuffer()),
    cMapUrl: asset("cmaps/"), standardFontDataUrl: asset("standard_fonts/"),
    wasmUrl: asset("wasm/"), useWasm: false
  });
  try {
    const pdf = await task.promise;
    await progress(0, pdf.numPages);
    const pages = [];
    let maxWidth = 0;
    let totalHeight = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      pages.push(page);
      maxWidth = Math.max(maxWidth, width);
      totalHeight += height;
    }
    // Reserve one pixel per rounded page height and one for the rounded width.
    const heightBudget = 32767 - pages.length;
    const maxScale = [1, 2, 3].includes(Number(targetScale)) ? Number(targetScale) : 2;
    const scale = Math.min(maxScale, 32766 / maxWidth, heightBudget / totalHeight,
      Math.sqrt(268000000 / (maxWidth * totalHeight)));
    if (!(scale > 0)) throw new Error("This PDF is too tall to save as one PNG.");
    const viewports = pages.map(page => page.getViewport({ scale }));
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(maxWidth * scale);
    canvas.height = viewports.reduce((sum, view) => sum + Math.ceil(view.height), 0);
    if (canvas.width * canvas.height > 268000000) throw new Error("This PDF is too large to save as one PNG.");
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const tile = document.createElement("canvas");
    let y = 0;
    for (const [i, page] of pages.entries()) {
      const viewport = viewports[i];
      tile.width = Math.ceil(viewport.width);
      tile.height = Math.ceil(viewport.height);
      // The offscreen extension document has no visible animation frames.
      // Print intent lets PDF.js finish rendering independently of repaint.
      await page.render({ canvas: tile, viewport, intent: "print" }).promise;
      context.drawImage(tile, Math.floor((canvas.width - tile.width) / 2), y);
      y += tile.height;
      page.cleanup();
      await progress(i + 1, pages.length);
    }
    tile.width = tile.height = 0;
    return canvas;
  } finally {
    await task.destroy();
  }
}
