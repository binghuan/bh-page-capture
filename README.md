# BH Page Capture

## Feature overview

![bh-page-capture — feature flow diagram](README-assets/project-preview.svg)

Conceptual feature flow based on this repository; this is a documentation diagram, not an application screenshot.

A small, private-by-default Chrome extension that captures the current tab as a full-page PNG or PDF. The capture happens locally: the extension scrolls the page in viewport-sized tiles, combines those tiles in the browser, and saves the result to Downloads.

## Install locally

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this repository folder.
4. Open any regular website, choose the BH Page Capture toolbar icon, and select **Save as PNG** or **Save as PDF**.

The page scrolls while the image is collected, then returns to your original position. The finished file appears in your Downloads folder. Chrome limits capture speed, so long pages can take a little while.

**Save as PDF** fits the screenshot to the width of portrait A4 sheets. Long pages are split into consecutive images, so text is not selectable and a page break can cross a line of text. On a PDF tab, it saves the original file with its existing pages and text intact.

In Edge or Chrome, open a PDF link ending in `.pdf` and choose **Save as PNG** to save all pages as one vertical PNG. Capture uses the original PDF and preserves your reading position. The viewer toolbar and unsaved annotations are excluded. Long documents are scaled down to fit the PNG.

PDF rendering uses the bundled Mozilla PDF.js 6.5.438 distribution. Its license and asset notices are in `vendor/pdfjs/`.

## Notes

- Chrome blocks extensions from capturing internal browser pages such as `chrome://extensions`.
- Very tall pages can exceed Chrome's maximum canvas size. In that case, use the browser print flow or split the capture into sections.
- Pages with a locked document and one large, visible vertical scrolling panel are supported (for example, app layouts with a header above the content). The header and footer are included once, and the panel returns to its original scroll position afterward.
- Small or partially clipped panels, multiple independent panels, and panels that also scroll horizontally are not combined into a full-page capture.
- Fixed toolbars are included once at the top rather than repeated throughout the image. Sticky toolbars inside a captured panel are also included once.

## Development checks

Run `node --test tests/capture.test.cjs` to check document and panel capture, overlapping tiles, fractional coordinates, restoration after errors, and compositor cropping.
