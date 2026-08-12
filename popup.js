const captureButton = document.querySelector("#capture");
const status = document.querySelector("#status");

captureButton.addEventListener("click", async () => {
  captureButton.disabled = true;
  renderStatus({ state: "capturing", message: "Starting capture…" });
  const result = await chrome.runtime.sendMessage({ type: "START_CAPTURE" });
  if (!result?.ok) renderStatus({ state: "error", message: result?.error || "Could not start capture." });
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "CAPTURE_STATUS") renderStatus(message.status);
});

chrome.runtime.sendMessage({ type: "GET_CAPTURE_STATUS" }).then(renderStatus);

function renderStatus(capture = { state: "idle" }) {
  const active = capture.state === "capturing" || capture.state === "saving";
  captureButton.disabled = active;
  status.textContent = capture.message || "Ready to capture";
  status.dataset.state = capture.state;
}
