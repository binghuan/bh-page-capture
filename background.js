const OFFSCREEN_DOCUMENT = "offscreen.html";
const DEBUGGER_VERSION = "1.3";
const A4_WIDTH_IN = 8.27;
const A4_HEIGHT_IN = 11.69;
const PDF_MARGIN_IN = 0.25;
const PRINTABLE_WIDTH_PX = (A4_WIDTH_IN - PDF_MARGIN_IN * 2) * 96;
const PDF_STREAM_CHUNK_BYTES = 1024 * 1024;

let currentCapture = null;

chrome.debugger.onDetach.addListener((source, reason) => {
  if (!currentCapture || currentCapture.debuggerTabId !== source.tabId) return;
  if (!["capturing", "saving"].includes(currentCapture.state)) return;
  currentCapture.debuggerTabId = null;
  setStatus({
    state: "error",
    message: reason === "canceled_by_user" ? "Capture cancelled." : "Capture was interrupted."
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "START_CAPTURE") {
    startCapture(message.format, message.scale)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "GET_CAPTURE_STATUS") {
    sendResponse(currentCapture ?? { state: "idle" });
    return;
  }

  if (message.type === "PDF_CAPTURE_PROGRESS" && currentCapture?.id === message.id) {
    setStatus({ ...currentCapture, completed: message.completed, total: message.total,
      message: `Rendering PDF… ${message.completed}/${message.total}` });
  }

  if (message.type === "PAGE_CAPTURE_INIT") {
    initializeCanvas(message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "PAGE_CAPTURE_PDF" && sender.tab) {
    renderPdf(sender.tab, message.id).then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "PAGE_CAPTURE_TILE") {
    captureTile(sender.tab, message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "PAGE_CAPTURE_COMPLETE") {
    finishCapture(message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "PAGE_CAPTURE_FAILED") {
    if (currentCapture?.id === message.id) {
      const tabId = currentCapture.debuggerTabId;
      detachDebugger(tabId).finally(() => {
        if (currentCapture?.id === message.id) {
          setStatus({ state: "error", message: message.error || "Could not capture this page." });
        }
      });
    }
    sendResponse({ ok: true });
  }
});

async function startCapture(format = "png", requestedScale = 2) {
  if (format !== "png" && format !== "pdf") return { ok: false, error: "Unknown output format." };
  if (["capturing", "saving"].includes(currentCapture?.state)) {
    return { ok: false, error: "A capture is already in progress." };
  }

  const scale = [1, 2, 3].includes(Number(requestedScale)) ? Number(requestedScale) : 2;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url || /^(chrome|edge|about|brave|chrome-extension):\/\//.test(tab.url)) {
    return { ok: false, error: "Chrome does not allow captures on this page." };
  }

  const id = crypto.randomUUID();
  await ensureOffscreenDocument();
  setStatus({
    state: "capturing", id, format, scale, debuggerTabId: null,
    completed: 0, total: 0, message: "Preparing page…"
  });

  try {
    if (/\.pdf$/i.test(new URL(tab.url).pathname) && /^(https?|file):/.test(tab.url)) {
      renderPdf(tab, id).catch((error) => setStatus({ state: "error", message: friendlyError(error) }));
      return { ok: true };
    }
    if (format === "pdf") {
      captureVectorPdf(tab, id).catch((error) => {
        if (currentCapture?.id === id) setStatus({ state: "error", message: friendlyError(error) });
      });
      return { ok: true };
    }
    startHighResPngCapture(tab, id, scale).catch((error) => {
      if (currentCapture?.id === id) setStatus({ state: "error", message: friendlyError(error) });
    });
    return { ok: true };
  } catch (error) {
    await detachDebugger(tab.id);
    setStatus({ state: "error", message: friendlyError(error) });
    return { ok: false, error: friendlyError(error) };
  }
}

async function startHighResPngCapture(tab, id, targetScale) {
  assertActiveCapture(id);
  const [{ result: info }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: inspectTabForCapture
  });
  assertActiveCapture(id);

  if (info?.isPdf) {
    return renderPdf(tab, id);
  }

  await attachDebugger(tab.id, id);
  try {
    await sendDebuggerCommand(tab.id, "Emulation.setDeviceMetricsOverride", {
      width: Math.max(1, Math.round(info.viewportWidth)),
      height: Math.max(1, Math.round(info.viewportHeight)),
      deviceScaleFactor: targetScale,
      mobile: false
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assertActiveCapture(id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: capturePage,
      args: [id]
    });
  } catch (error) {
    await detachDebugger(tab.id);
    throw error;
  }
}

async function captureVectorPdf(tab, id) {
  assertActiveCapture(id);
  const [{ result: info }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: prepareVectorPdfPage,
    args: [id]
  });
  assertActiveCapture(id);

  if (info?.isPdf) {
    return renderPdf(tab, id);
  }

  let streamHandle = null;
  try {
    await attachDebugger(tab.id, id);
    assertActiveCapture(id);
    setStatus({ ...currentCapture, message: "Generating vector PDF…" });

    await sendDebuggerCommand(tab.id, "Emulation.setEmulatedMedia", { media: "screen" });
    const pdfScale = computeVectorPdfScale(info.viewportWidth);
    const { stream } = await sendDebuggerCommand(tab.id, "Page.printToPDF", {
      landscape: false,
      displayHeaderFooter: false,
      printBackground: true,
      preferCSSPageSize: false,
      paperWidth: A4_WIDTH_IN,
      paperHeight: A4_HEIGHT_IN,
      marginTop: PDF_MARGIN_IN,
      marginBottom: PDF_MARGIN_IN,
      marginLeft: PDF_MARGIN_IN,
      marginRight: PDF_MARGIN_IN,
      scale: pdfScale,
      transferMode: "ReturnAsStream"
    });
    streamHandle = stream;
    assertActiveCapture(id);

    setStatus({ ...currentCapture, state: "saving", message: "Saving PDF…" });
    await sendToOffscreen({ type: "OFFSCREEN_PDF_STREAM_INIT" });
    while (true) {
      const chunk = await sendDebuggerCommand(tab.id, "IO.read", {
        handle: streamHandle,
        size: PDF_STREAM_CHUNK_BYTES
      });
      if (chunk.data) {
        await sendToOffscreen({
          type: "OFFSCREEN_PDF_STREAM_CHUNK",
          data: chunk.data,
          base64Encoded: Boolean(chunk.base64Encoded)
        });
      }
      if (chunk.eof) break;
    }
    const result = await sendToOffscreen({ type: "OFFSCREEN_PDF_STREAM_FINISH" });
    await detachDebugger(tab.id);
    await downloadBlobUrl(result.url, makeFilename(info.title || tab.title, "pdf"), id);
  } finally {
    if (streamHandle) {
      await sendDebuggerCommand(tab.id, "IO.close", { handle: streamHandle }).catch(() => {});
    }
    await detachDebugger(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: restoreVectorPdfPage,
      args: [id]
    }).catch(() => {});
  }
}

function computeVectorPdfScale(viewportWidth) {
  if (!(viewportWidth > 0)) return 1;
  return Math.max(0.1, Math.min(1, PRINTABLE_WIDTH_PX / viewportWidth));
}

async function attachDebugger(tabId, captureId) {
  await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
  if (currentCapture?.id === captureId) {
    currentCapture.debuggerTabId = tabId;
  }
}

async function detachDebugger(tabId) {
  if (!tabId) return;
  if (currentCapture?.debuggerTabId === tabId) {
    currentCapture.debuggerTabId = null;
  }
  await sendDebuggerCommand(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
  await sendDebuggerCommand(tabId, "Emulation.setEmulatedMedia", { media: "" }).catch(() => {});
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

function sendDebuggerCommand(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function renderPdf(tab, id) {
  assertActiveCapture(id);
  if (currentCapture.format === "pdf") {
    return finishCapture({ id, title: tab.title || "PDF" }, tab.url);
  }
  setStatus({ ...currentCapture, message: "Opening PDF…" });
  await sendToOffscreen({ type: "OFFSCREEN_RENDER_PDF", url: tab.url, id, scale: currentCapture.scale });
  await finishCapture({ id, title: tab.title || "PDF" });
}

async function initializeCanvas(message) {
  assertActiveCapture(message.id);
  const total = message.columns * message.rows;
  setStatus({ ...currentCapture, total, completed: 0, message: `Capturing ${currentCapture.scale}x PNG…` });
  return sendToOffscreen({
    type: "OFFSCREEN_INIT",
    width: message.width,
    height: message.height,
    scale: message.scale
  });
}

async function captureTile(tab, message) {
  assertActiveCapture(message.id);
  if (!tab?.windowId) throw new Error("The page is no longer available.");

  let dataUrl;
  if (currentCapture.debuggerTabId === tab.id) {
    const { data } = await sendDebuggerCommand(tab.id, "Page.captureScreenshot", {
      format: "png",
      fromSurface: true
    });
    dataUrl = `data:image/png;base64,${data}`;
  } else {
    const liveTab = await chrome.tabs.get(tab.id);
    if (!liveTab.active) throw new Error("Keep the captured tab focused until the screenshot is complete.");
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  }

  await sendToOffscreen({
    type: "OFFSCREEN_DRAW_TILE",
    dataUrl,
    x: message.x,
    y: message.y,
    regions: message.regions
  });

  const completed = currentCapture.completed + 1;
  setStatus({
    ...currentCapture,
    completed,
    message: `Capturing ${currentCapture.scale}x PNG… ${Math.min(completed, currentCapture.total)}/${currentCapture.total}`
  });
  return { ok: true };
}

async function finishCapture(message, sourcePdfUrl) {
  assertActiveCapture(message.id);
  const { format, debuggerTabId } = currentCapture;
  await detachDebugger(debuggerTabId);
  setStatus({ ...currentCapture, state: "saving", message: `Saving ${format.toUpperCase()}…` });
  const filename = makeFilename(message.title, format);
  const result = await sendToOffscreen({
    type: "OFFSCREEN_SAVE", format, sourcePdfUrl
  });
  await downloadBlobUrl(result.url, filename, message.id);
  return { ok: true };
}

async function downloadBlobUrl(url, filename, captureId) {
  try {
    await chrome.downloads.download({ url, filename, saveAs: false });
  } finally {
    // The downloads manager has accepted the Blob URL at this point. Keep it
    // alive briefly so the browser can finish reading a large file.
    setTimeout(() => sendToOffscreen({ type: "OFFSCREEN_REVOKE_EXPORT", url }).catch(() => {}), 60_000);
  }
  setStatus({ ...currentCapture, state: "complete", message: "Saved to Downloads", filename });
  setTimeout(() => {
    if (currentCapture?.id === captureId) setStatus({ state: "idle" });
  }, 7000);
}

function assertActiveCapture(id) {
  if (currentCapture?.id !== id || currentCapture.state !== "capturing") {
    throw new Error("This capture session is no longer active.");
  }
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT,
    reasons: ["BLOBS", "WORKERS"],
    justification: "Render PDF pages with a local worker and assemble downloadable PNG or PDF files."
  });
}

function sendToOffscreen(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response?.ok) return reject(new Error(response?.error || "The image compositor did not respond."));
      resolve(response);
    });
  });
}

function setStatus(status) {
  currentCapture = status;
  chrome.runtime.sendMessage({ type: "CAPTURE_STATUS", status }).catch(() => {});
}

function makeFilename(title = "page", format) {
  const safeTitle = title
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "page";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${safeTitle} — ${stamp}.${format}`;
}

function friendlyError(error) {
  const message = error?.message || "Could not capture this page.";
  if (message.includes("Cannot access") || message.includes("Cannot attach to this target")) {
    return "This page does not allow extension access.";
  }
  if (message.includes("Another debugger is already attached")) {
    return "Close DevTools on this tab and try again.";
  }
  return message;
}

function inspectTabForCapture() {
  return {
    isPdf: document.contentType === "application/pdf",
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight
  };
}

async function prepareVectorPdfPage(captureId) {
  if (document.contentType === "application/pdf") return { isPdf: true };

  const root = document.scrollingElement || document.documentElement;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const elements = [...document.querySelectorAll("*")];
  const container = root.scrollHeight <= viewportHeight + 1
    ? elements.filter((element) => {
      if (element === root) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return /^(auto|scroll)$/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 1
        && element.clientWidth >= viewportWidth * 0.75
        && element.clientHeight >= viewportHeight * 0.5
        && rect.top >= 0 && rect.left >= 0
        && rect.bottom <= viewportHeight + 1 && rect.right <= viewportWidth + 1
        && style.visibility === "visible";
    }).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]
    : null;
  const scroller = container || root;
  const startX = window.scrollX;
  const startY = window.scrollY;
  const containerScrollX = container ? container.scrollLeft : 0;
  const containerScrollY = container ? container.scrollTop : 0;
  const savedStyles = new Map();
  const rememberStyle = (element) => {
    if (!savedStyles.has(element)) savedStyles.set(element, element.getAttribute("style"));
  };

  window.scrollTo({ left: 0, top: 0, behavior: "instant" });
  if (container) container.scrollTo({ left: 0, top: 0, behavior: "instant" });

  // Prevent fixed headers/overlays from repeating on every printed PDF page.
  for (const element of elements) {
    if (element === scroller || element.contains(scroller)) continue;
    const style = getComputedStyle(element);
    if (style.position === "fixed" && style.visibility !== "hidden" && style.display !== "none") {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      rememberStyle(element);
      element.style.setProperty("position", "absolute", "important");
      element.style.setProperty("top", `${rect.top}px`, "important");
      element.style.setProperty("bottom", "auto", "important");
    }
  }

  // Unlock app-style scroll containers so printToPDF captures all pages.
  if (container) {
    for (let current = container; current && current.nodeType === 1; current = current.parentElement) {
      rememberStyle(current);
      current.style.setProperty("height", "auto", "important");
      current.style.setProperty("max-height", "none", "important");
      current.style.setProperty("overflow", "visible", "important");
      current.style.setProperty("overflow-y", "visible", "important");
    }
  }

  const styleTag = document.createElement("style");
  styleTag.textContent = "* { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }";
  (document.head || document.documentElement).appendChild(styleTag);

  // Trigger lazy-loaded images so they appear crisp in the generated PDF.
  const pendingImages = [];
  for (const img of document.querySelectorAll("img")) {
    if (!img.complete && img.loading === "lazy") {
      img.loading = "eager";
      pendingImages.push(new Promise((resolve) => {
        img.addEventListener("load", resolve, { once: true });
        img.addEventListener("error", resolve, { once: true });
      }));
    }
  }
  if (pendingImages.length) {
    await Promise.race([
      Promise.all(pendingImages),
      new Promise((resolve) => setTimeout(resolve, 1500))
    ]);
  }
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  globalThis.__bhVectorPdfRestore = globalThis.__bhVectorPdfRestore || new Map();
  globalThis.__bhVectorPdfRestore.set(captureId, {
    savedStyles, styleTag, container, startX, startY, containerScrollX, containerScrollY
  });

  return { isPdf: false, title: document.title, viewportWidth, viewportHeight };
}

function restoreVectorPdfPage(captureId) {
  const state = globalThis.__bhVectorPdfRestore?.get(captureId);
  if (!state) return;
  globalThis.__bhVectorPdfRestore.delete(captureId);
  state.styleTag?.remove();
  state.savedStyles.forEach((style, element) => {
    if (style === null) element.removeAttribute("style");
    else element.setAttribute("style", style);
  });
  window.scrollTo({ left: state.startX, top: state.startY, behavior: "instant" });
  if (state.container) {
    state.container.scrollTo({ left: state.containerScrollX, top: state.containerScrollY, behavior: "instant" });
  }
}

// Runs in an isolated world inside the page. It scrolls each viewport-sized tile,
// asks the service worker to capture it, then restores the page exactly as found.
async function capturePage(captureId) {
  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const waitForPaint = async () => {
    if (typeof requestAnimationFrame === "function") {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    await sleep(150);
  };
  const message = (payload) => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response?.ok) return reject(new Error(response?.error || "Capture failed."));
      resolve(response);
    });
  });
  const uniquePositions = (size, viewport) => {
    const maximum = Math.max(0, size - viewport);
    const positions = [];
    for (let point = 0; point <= maximum; point += viewport) positions.push(point);
    if (!positions.length || positions.at(-1) !== maximum) positions.push(maximum);
    return [...new Set(positions)];
  };

  if (document.contentType === "application/pdf") {
    try {
      await message({ type: "PAGE_CAPTURE_PDF", id: captureId });
    } catch (error) {
      await message({ type: "PAGE_CAPTURE_FAILED", id: captureId, error: error.message });
    }
    return;
  }

  const root = document.scrollingElement || document.documentElement;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const elements = [...document.querySelectorAll("*")];
  // App layouts often lock the document and scroll a large main element instead.
  // Ignore small panels and partially clipped containers: they are not the page.
  const container = root.scrollHeight <= viewportHeight + 1
    ? elements.filter((element) => {
      if (element === root) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return /^(auto|scroll)$/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 1
        && element.clientWidth >= viewportWidth * 0.75
        && element.clientHeight >= viewportHeight * 0.5
        && rect.top >= 0 && rect.left >= 0
        && rect.bottom <= viewportHeight + 1 && rect.right <= viewportWidth + 1
        && style.visibility === "visible";
    }).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]
    : null;
  const scroller = container || root;
  const startX = container ? container.scrollLeft : window.scrollX;
  const startY = container ? container.scrollTop : window.scrollY;
  const savedStyles = new Map();
  const rememberStyle = (element) => {
    if (!savedStyles.has(element)) savedStyles.set(element, element.getAttribute("style"));
  };
  const overlays = elements.filter((element) => {
    const position = getComputedStyle(element).position;
    // Never hide the scrolling element or an ancestor containing the page.
    return (position === "fixed" || position === "sticky")
      && element !== scroller && !element.contains(scroller)
      && (!container || container.contains(element));
  });
  const scrollTo = (x, y) => container
    ? container.scrollTo({ left: x, top: y, behavior: "instant" })
    : window.scrollTo({ left: x, top: y, behavior: "instant" });

  try {
    rememberStyle(scroller);
    scroller.style.setProperty("scroll-behavior", "auto", "important");
    scroller.style.setProperty("scroll-snap-type", "none", "important");
    const rect = container?.getBoundingClientRect();
    const top = container ? rect.top + container.clientTop : 0;
    const tileHeight = container ? container.clientHeight : viewportHeight;
    const contentHeight = container ? container.scrollHeight
      : Math.max(root.scrollHeight, document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
    const width = container ? viewportWidth
      : Math.max(root.scrollWidth, document.documentElement.scrollWidth, document.body?.scrollWidth || 0);
    const height = container ? viewportHeight + contentHeight - tileHeight : contentHeight;
    const xs = uniquePositions(width, viewportWidth);
    const ys = uniquePositions(contentHeight, tileHeight);

    if (container && container.scrollWidth > container.clientWidth + 1) {
      throw new Error("This page's content panel also scrolls horizontally. Only vertical panels are supported.");
    }
    await message({
      type: "PAGE_CAPTURE_INIT", id: captureId, width, height,
      scale: window.devicePixelRatio, columns: xs.length, rows: ys.length
    });

    let isFirstTile = true;
    let coveredY = 0;
    for (const requestedY of ys) {
      for (const requestedX of xs) {
        scrollTo(requestedX, requestedY);
        if (!isFirstTile) overlays.forEach((element) => {
          rememberStyle(element);
          element.style.setProperty("visibility", "hidden", "important");
        });
        await waitForPaint();
        const x = container ? container.scrollLeft : window.scrollX;
        const y = container ? container.scrollTop : window.scrollY;
        if (Math.abs(y - requestedY) > 1 || Math.abs(x - requestedX) > 1) {
          throw new Error("The page could not scroll to the next screenshot. Please try again after it finishes loading.");
        }
        let regions;
        if (container) {
          regions = [];
          if (isFirstTile && top > 0) {
            regions.push({ sx: 0, sy: 0, width, height: top, x: 0, y: 0 });
          }
          // Draw only new rows so the final overlapping tile cannot erase
          // content (including the first appearance of a sticky toolbar).
          const skip = Math.max(0, coveredY - y);
          regions.push({ sx: 0, sy: top + skip, width,
            height: tileHeight - skip, x: 0, y: top + y + skip });
          coveredY = y + tileHeight;
          if (requestedY === ys.at(-1) && top + tileHeight < viewportHeight) {
            regions.push({ sx: 0, sy: top + tileHeight, width,
              height: viewportHeight - top - tileHeight, x: 0, y: top + contentHeight });
          }
        }
        await message({ type: "PAGE_CAPTURE_TILE", id: captureId, x, y, regions });
        isFirstTile = false;
      }
    }
    await message({ type: "PAGE_CAPTURE_COMPLETE", id: captureId, title: document.title });
  } catch (error) {
    chrome.runtime.sendMessage({ type: "PAGE_CAPTURE_FAILED", id: captureId, error: error.message }).catch(() => {});
  } finally {
    scrollTo(startX, startY);
    savedStyles.forEach((style, element) => {
      if (style === null) element.removeAttribute("style");
      else element.setAttribute("style", style);
    });
  }
}
