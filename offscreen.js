let canvas;
let context;
let scale = 1;
let exportUrl;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message.type?.startsWith("OFFSCREEN_")) return;
  handleMessage(message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

async function handleMessage(message) {
  if (message.type === "OFFSCREEN_INIT") {
    scale = message.scale;
    const pixelWidth = Math.ceil(message.width * scale);
    const pixelHeight = Math.ceil(message.height * scale);
    if (pixelWidth > 32_767 || pixelHeight > 32_767 || pixelWidth * pixelHeight > 268_000_000) {
      throw new Error("This page is too large to save as one PNG. Capture it in smaller sections.");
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
    context.drawImage(image, Math.round(message.x * scale), Math.round(message.y * scale));
    return { ok: true };
  }

  if (message.type === "OFFSCREEN_SAVE") {
    if (!canvas) throw new Error("There is no image to save.");
    const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Could not create PNG.")), "image/png"));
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

function loadImage(source) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("A screenshot tile could not be decoded."));
    image.src = source;
  });
}
