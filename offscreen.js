let canvas;
let context;
let scale = 1;
let exportUrl;
let pdfChunks = [];

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message.type?.startsWith("OFFSCREEN_")) return;
  handleMessage(message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

async function handleMessage(message) {
  if (message.type === "OFFSCREEN_RENDER_PDF") {
    const { renderPdfCanvas } = await import("./pdf-capture.mjs");
    canvas = await renderPdfCanvas(message.url, (completed, total) =>
      chrome.runtime.sendMessage({ type: "PDF_CAPTURE_PROGRESS", id: message.id, completed, total }),
      message.scale);
    return { ok: true };
  }

  if (message.type === "OFFSCREEN_PDF_STREAM_INIT") {
    pdfChunks = [];
    return { ok: true };
  }

  if (message.type === "OFFSCREEN_PDF_STREAM_CHUNK") {
    pdfChunks.push(message.base64Encoded ? decodeBase64(message.data) : new TextEncoder().encode(message.data));
    return { ok: true };
  }

  if (message.type === "OFFSCREEN_PDF_STREAM_FINISH") {
    if (!pdfChunks.length) throw new Error("No PDF data was received.");
    const blob = new Blob(pdfChunks, { type: "application/pdf" });
    pdfChunks = [];
    if (exportUrl) URL.revokeObjectURL(exportUrl);
    exportUrl = URL.createObjectURL(blob);
    return { ok: true, url: exportUrl };
  }

  if (message.type === "OFFSCREEN_INIT") {
    scale = message.scale;
    const pixelWidth = Math.ceil(message.width * scale);
    const pixelHeight = Math.ceil(message.height * scale);
    if (pixelWidth > 32_767 || pixelHeight > 32_767 || pixelWidth * pixelHeight > 268_000_000) {
      throw new Error(
        scale > 1
          ? `This page is too large for ${scale}x PNG (${pixelWidth}×${pixelHeight}px). Try a lower PNG resolution or Save as PDF.`
          : "This page is too large to capture as PNG. Try Save as PDF instead."
      );
    }
    canvas = document.createElement("canvas");
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    context = canvas.getContext("2d");
    return { ok: true };
  }

  if (message.type === "OFFSCREEN_DRAW_TILE") {
    if (!canvas) throw new Error("The image canvas has not been initialized.");
    const image = await loadImage(message.dataUrl);
    if (message.regions) {
      for (const region of message.regions) {
        const sx = Math.round(region.sx * scale);
        const sy = Math.round(region.sy * scale);
        const sw = Math.round((region.sx + region.width) * scale) - sx;
        const sh = Math.round((region.sy + region.height) * scale) - sy;
        const dx = Math.round(region.x * scale);
        const dy = Math.round(region.y * scale);
        const dw = Math.round((region.x + region.width) * scale) - dx;
        const dh = Math.round((region.y + region.height) * scale) - dy;
        if (sw > 0 && sh > 0) context.drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh);
      }
    } else {
      context.drawImage(image, Math.round(message.x * scale), Math.round(message.y * scale));
    }
    return { ok: true };
  }

  if (message.type === "OFFSCREEN_SAVE") {
    if (!canvas && !message.sourcePdfUrl) throw new Error("There is no image to save.");
    let blob;
    if (message.format === "pdf") {
      const { exportPdf } = await import("./pdf-export.mjs");
      blob = await exportPdf(canvas, message.sourcePdfUrl);
    } else {
      blob = await new Promise((resolve, reject) => canvas.toBlob((value) =>
        value ? resolve(value) : reject(new Error("Could not create PNG.")), "image/png"));
    }
    if (exportUrl) URL.revokeObjectURL(exportUrl);
    exportUrl = URL.createObjectURL(blob);
    canvas = undefined;
    context = undefined;
    return { ok: true, url: exportUrl };
  }

  if (message.type === "OFFSCREEN_REVOKE_EXPORT") {
    if (exportUrl === message.url) {
      URL.revokeObjectURL(exportUrl);
      exportUrl = undefined;
    }
    return { ok: true };
  }

  return { ok: false, error: "Unknown compositor action." };
}

function decodeBase64(data) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function loadImage(source) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("A screenshot tile could not be decoded."));
    image.src = source;
  });
}
