const OFFSCREEN_DOCUMENT = "offscreen.html";

let currentCapture = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "START_CAPTURE") {
    startCapture().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "GET_CAPTURE_STATUS") {
    sendResponse(currentCapture ?? { state: "idle" });
    return;
  }

  if (message.type === "PAGE_CAPTURE_INIT") {
    initializeCanvas(message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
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

async function startCapture() {
  if (currentCapture?.state === "capturing") {
    return { ok: false, error: "A capture is already in progress." };
  }

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url || /^(chrome|edge|about|brave):\/\//.test(tab.url)) {
    return { ok: false, error: "Chrome does not allow screenshots on this page." };
  }

  const id = crypto.randomUUID();
  await ensureOffscreenDocument();
  setStatus({ state: "capturing", id, completed: 0, total: 0, message: "Preparing page…" });

  try {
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
    y: message.y
  });

  const completed = currentCapture.completed + 1;
  setStatus({
    ...currentCapture,
    completed,
    message: `Capturing page… ${Math.min(completed, currentCapture.total)}/${currentCapture.total}`
  });
  return { ok: true };
}

async function finishCapture(message) {
  assertActiveCapture(message.id);
  setStatus({ ...currentCapture, state: "saving", message: "Saving PNG…" });
  const filename = makeFilename(message.title);
  const result = await sendToOffscreen({
    type: "OFFSCREEN_SAVE"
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
    reasons: ["BLOBS"],
    justification: "Combine viewport screenshots into one downloadable PNG."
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

function makeFilename(title = "page") {
  const safeTitle = title
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "page";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${safeTitle} — ${stamp}.png`;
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

  const root = document.scrollingElement || document.documentElement;
  const startX = window.scrollX;
  const startY = window.scrollY;
  const fixedElements = [...document.querySelectorAll("*")]
    .filter((element) => getComputedStyle(element).position === "fixed")
    .map((element) => ({ element, style: element.getAttribute("style") }));

  try {
    const width = Math.max(root.scrollWidth, document.documentElement.scrollWidth, document.body?.scrollWidth || 0);
    const height = Math.max(root.scrollHeight, document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const xs = uniquePositions(width, viewportWidth);
    const ys = uniquePositions(height, viewportHeight);

    await message({
      type: "PAGE_CAPTURE_INIT",
      id: captureId,
      width,
      height,
      scale: window.devicePixelRatio,
      columns: xs.length,
      rows: ys.length
    });

    let isFirstTile = true;
    for (const requestedY of ys) {
      for (const requestedX of xs) {
        window.scrollTo(requestedX, requestedY);
        // Chrome permits at most two captureVisibleTab calls per second.
        await sleep(550);
        if (!isFirstTile) fixedElements.forEach(({ element }) => {
          element.style.setProperty("visibility", "hidden", "important");
        });
        await message({ type: "PAGE_CAPTURE_TILE", id: captureId, x: window.scrollX, y: window.scrollY });
        isFirstTile = false;
      }
    }

    await message({ type: "PAGE_CAPTURE_COMPLETE", id: captureId, title: document.title });
  } catch (error) {
    chrome.runtime.sendMessage({ type: "PAGE_CAPTURE_FAILED", id: captureId, error: error.message }).catch(() => {});
  } finally {
    fixedElements.forEach(({ element, style }) => {
      if (style === null) element.removeAttribute("style");
      else element.setAttribute("style", style);
    });
    window.scrollTo(startX, startY);
  }
}
