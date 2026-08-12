# BH Page Capture

A small, private-by-default Chrome extension that captures the current tab as a full-page PNG. The capture happens locally: the extension scrolls the page in viewport-sized tiles, combines those tiles in the browser, and saves the result to Downloads.

## Install locally

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this repository folder.
4. Open any regular website, choose the BH Page Capture toolbar icon, and select **Capture full page**.

The page scrolls while the image is collected, then returns to your original position. The finished PNG appears in your Downloads folder. Chrome limits capture speed, so long pages can take a little while.

## Notes

- Chrome blocks extensions from capturing internal browser pages such as `chrome://extensions`.
- Very tall pages can exceed Chrome's maximum canvas size. In that case, use the browser print flow or split the capture into sections.
- Fixed toolbars are included once at the top rather than repeated throughout the image.
