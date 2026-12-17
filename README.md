# BH Page Capture

## Feature overview

![bh-page-capture — feature flow diagram](README-assets/project-preview.svg)

Conceptual feature flow based on this repository; this is a documentation diagram, not an application screenshot.

A small, private-by-default Chrome extension that captures the current tab as a high-resolution full-page PNG (1x / 2x / 3x) or a true vector PDF. Everything happens locally in the browser and saves directly to Downloads.

## Install locally

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this repository folder.
4. Open any regular website, choose the BH Page Capture toolbar icon, pick your **PNG resolution** (`1x`, `2x`, or `3x`), and select **Save as PNG** or **Save as PDF**.

**Save as PNG** temporarily overrides the page's device scale factor via Chrome DevTools Protocol so you can capture sharp `2x` or `3x` Retina-quality PNGs even on a `1x` external display without changing the page's layout width. The page scrolls while tiles are collected, then returns to your original position.

**Save as PDF** generates a true vector PDF via Chrome's `Page.printToPDF` with screen styles and backgrounds preserved, so text and SVGs stay razor-sharp at any zoom level, text remains selectable/searchable, and long pages are not limited by canvas height. On an existing PDF tab, it saves the original PDF file unchanged.

In Edge or Chrome, open a PDF link ending in `.pdf` and choose **Save as PNG** to save all pages as one vertical PNG. Capture uses the original PDF and preserves your reading position. The viewer toolbar and unsaved annotations are excluded. Long documents are scaled down to fit the PNG.

PDF rendering uses the bundled Mozilla PDF.js 6.5.438 distribution. Its license and asset notices are in `vendor/pdfjs/`.

## Notes

- Chrome blocks extensions from capturing internal browser pages such as `chrome://extensions`.
- Because the extension uses Chrome's `debugger` permission for high-DPI PNG rendering and vector PDF export, Chrome briefly displays a debugging banner at the top of the tab while a capture is running and removes it automatically once finished.
- Very tall pages at `2x` or `3x` can exceed Chrome's maximum `<canvas>` size (`32,767px` height or `268M` pixels). In that case, choose a lower PNG resolution or use **Save as PDF**.
- Pages with a locked document and one large, visible vertical scrolling panel are supported (for example, app layouts with a header above the content). The header and footer are included once, and the panel returns to its original scroll position afterward.
- Small or partially clipped panels, multiple independent panels, and panels that also scroll horizontally are not combined into a full-page capture.
- Fixed toolbars are included once at the top rather than repeated throughout the image. Sticky toolbars inside a captured panel are also included once.

## Development checks

Run `node --test tests/capture.test.cjs` to check document and panel capture, overlapping tiles, fractional coordinates, restoration after errors, and compositor cropping.
