const buttons = document.querySelectorAll("button[data-format]");
const status = document.querySelector("#status");

for (const button of buttons) {
  button.addEventListener("click", async () => {
    renderStatus({ state: "capturing", message: "Starting capture…" });
    try {
      const result = await chrome.runtime.sendMessage({ type: "START_CAPTURE", format: button.dataset.format });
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

function renderStatus(capture = { state: "idle" }) {
  const active = capture.state === "capturing" || capture.state === "saving";
  for (const button of buttons) button.disabled = active;
  status.textContent = capture.message || "Ready to capture";
  status.dataset.state = capture.state;
}
