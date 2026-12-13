const OFFSCREEN_DOCUMENT = "offscreen.html";

let currentCapture = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "START_CAPTURE") {
    startCapture(message.format).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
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
      setStatus({ state: "error", message: message.error || "Could not capture this page." });
    }
    sendResponse({ ok: true });
  }
});

async function startCapture(format = "png") {
  if (format !== "png" && format !== "pdf") return { ok: false, error: "Unknown output format." };
  if (["capturing", "saving"].includes(currentCapture?.state)) {
    return { ok: false, error: "A capture is already in progress." };
  }

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url || /^(chrome|edge|about|brave):\/\//.test(tab.url)) {
    return { ok: false, error: "Chrome does not allow screenshots on this page." };
  }

  const id = crypto.randomUUID();
  await ensureOffscreenDocument();
  setStatus({ state: "capturing", id, format, completed: 0, total: 0, message: "Preparing page…" });

  try {
    if (/\.pdf$/i.test(new URL(tab.url).pathname) && /^(https?|file):/.test(tab.url)) {
      renderPdf(tab, id).catch((error) => setStatus({ state: "error", message: friendlyError(error) }));
      return { ok: true };
    }
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: capturePage,
      args: [id]
    }).catch((error) => setStatus({ state: "error", message: friendlyError(error) }));
    return { ok: true };
  } catch (error) {
    setStatus({ state: "error", message: friendlyError(error) });
    return { ok: false, error: friendlyError(error) };
  }
}

async function renderPdf(tab, id) {
  assertActiveCapture(id);
  if (currentCapture.format === "pdf") {
    return finishCapture({ id, title: tab.title || "PDF" }, tab.url);
  }
  setStatus({ ...currentCapture, message: "Opening PDF…" });
  await sendToOffscreen({ type: "OFFSCREEN_RENDER_PDF", url: tab.url, id });
  await finishCapture({ id, title: tab.title || "PDF" });
}

async function initializeCanvas(message) {
  assertActiveCapture(message.id);
  const total = message.columns * message.rows;
  setStatus({ ...currentCapture, total, completed: 0, message: "Capturing page…" });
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
  const liveTab = await chrome.tabs.get(tab.id);
  if (!liveTab.active) throw new Error("Keep the captured tab focused until the screenshot is complete.");

  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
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
    message: `Capturing page… ${Math.min(completed, currentCapture.total)}/${currentCapture.total}`
  });
  return { ok: true };
}

async function finishCapture(message, sourcePdfUrl) {
  assertActiveCapture(message.id);
  const { format } = currentCapture;
  setStatus({ ...currentCapture, state: "saving", message: `Saving ${format.toUpperCase()}…` });
  const filename = makeFilename(message.title, format);
  const result = await sendToOffscreen({
    type: "OFFSCREEN_SAVE", format, sourcePdfUrl
  });
  try {
    await chrome.downloads.download({ url: result.url, filename, saveAs: false });
  } finally {
    // The downloads manager has accepted the Blob URL at this point. Keep it
    // alive briefly so the browser can finish reading a large image.
    setTimeout(() => sendToOffscreen({ type: "OFFSCREEN_REVOKE_EXPORT", url: result.url }).catch(() => {}), 60_000);
  }
  setStatus({ ...currentCapture, state: "complete", message: "Saved to Downloads", filename });
  setTimeout(() => {
    if (currentCapture?.id === message.id) setStatus({ state: "idle" });
  }, 7000);
  return { ok: true };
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
    justification: "Render PDF pages with a local worker and combine pages or screenshots into a downloadable PNG or PDF."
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
  if (message.includes("Cannot access")) return "This page does not allow extension access.";
  return message;
}

// Runs in an isolated world inside the page. It scrolls each viewport-sized tile,
// asks the service worker to capture it, then restores the page exactly as found.
async function capturePage(captureId) {
  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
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
        // Chrome permits at most two captureVisibleTab calls per second.
        await sleep(550);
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
