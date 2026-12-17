const SCALE_STORAGE_KEY = "bh-page-capture-png-scale";
const buttons = document.querySelectorAll("button[data-format]");
const pngButton = document.querySelector('button[data-format="png"]');
const scaleButtons = document.querySelectorAll("button[data-scale]");
const status = document.querySelector("#status");

let selectedScale = loadScale();
renderScale();

for (const button of scaleButtons) {
  button.addEventListener("click", () => {
    selectedScale = Number(button.dataset.scale);
    try { localStorage.setItem(SCALE_STORAGE_KEY, String(selectedScale)); } catch {}
    renderScale();
  });
}

for (const button of buttons) {
  button.addEventListener("click", async () => {
    renderStatus({ state: "capturing", message: "Starting capture…" });
    try {
      const payload = { type: "START_CAPTURE", format: button.dataset.format };
      if (button.dataset.format === "png") payload.scale = selectedScale;
      const result = await chrome.runtime.sendMessage(payload);
      if (!result?.ok) throw new Error(result?.error || "Could not start capture.");
    } catch (error) {
      renderStatus({ state: "error", message: error.message });
    }
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "CAPTURE_STATUS") renderStatus(message.status);
});

chrome.runtime.sendMessage({ type: "GET_CAPTURE_STATUS" }).then(renderStatus);

function loadScale() {
  try {
    const saved = Number(localStorage.getItem(SCALE_STORAGE_KEY));
    if (saved === 1 || saved === 2 || saved === 3) return saved;
  } catch {}
  return 2;
}

function renderScale() {
  for (const button of scaleButtons) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.scale) === selectedScale));
  }
  if (pngButton) pngButton.textContent = `Save as PNG (${selectedScale}x)`;
}

function renderStatus(capture = { state: "idle" }) {
  const active = capture.state === "capturing" || capture.state === "saving";
  for (const button of buttons) button.disabled = active;
  for (const button of scaleButtons) button.disabled = active;
  status.textContent = capture.message || "Ready to capture";
  status.dataset.state = capture.state;
}
