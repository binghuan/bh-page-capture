const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const captureSource = fs.readFileSync('background.js', 'utf8').split('async function capturePage(captureId) {')[1];

function element({ height = 800, content = height, width = 1200, top = 0, overflow = 'visible', position = 'static', parent = null } = {}) {
  let style = 'color: red';
  return {
    clientHeight: height, scrollHeight: content, clientWidth: width, scrollWidth: width,
    clientTop: 0, scrollTop: 0, scrollLeft: 0, parent,
    computed: { overflowY: overflow, position, visibility: 'visible' },
    style: { setProperty: (key, value) => { style += `;${key}:${value}`; } },
    getAttribute: () => style,
    setAttribute: (_key, value) => { style = value; },
    removeAttribute: () => { style = null; },
    getBoundingClientRect: () => ({ top, left: 0, bottom: top + height, right: width }),
    contains(other) { for (let p = other.parent; p; p = p.parent) if (p === this) return true; return false; },
    scrollTo({ left, top }) { this.scrollLeft = left; this.scrollTop = Math.min(top, this.scrollHeight - this.clientHeight); }
  };
}

async function capture({ nested = true, failTile = false, fractional = false, smallPanel = false, contentType = 'text/html' } = {}) {
  const root = element({ content: nested ? 800 : 2100 });
  const panel = element({ height: fractional ? 708 : 700, top: fractional ? 91.75 : 100,
    content: 2100 + 175, overflow: 'auto', width: smallPanel ? 250 : 1200, parent: root });
  panel.scrollTop = 123;
  const sticky = element({ height: 40, position: 'sticky', parent: panel });
  const messages = [];
  const window = { innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1.25, scrollX: 0, scrollY: nested ? 0 : 47,
    scrollTo({ left, top }) { this.scrollX = left; this.scrollY = Math.min(top, root.scrollHeight - 800); } };
  const sandbox = {
    window, document: { contentType, scrollingElement: root, documentElement: root, body: root, title: 'Fixture',
      querySelectorAll: () => nested ? [root, panel, sticky] : [root] },
    getComputedStyle: e => e.computed, setTimeout: callback => callback(),
    chrome: { runtime: { sendMessage(payload, callback) {
      messages.push(payload);
      callback?.(failTile && payload.type === 'PAGE_CAPTURE_TILE' && messages.filter(m => m.type === 'PAGE_CAPTURE_TILE').length === 2 ? { ok: false, error: 'fixture failure' } : { ok: true });
      return Promise.resolve();
    } } }
  };
  vm.createContext(sandbox);
  await vm.runInContext(`(async function capturePage(captureId) {${captureSource})("test")`, sandbox);
  return { messages, root, panel, sticky, window };
}

test('PDF documents request PDF rendering without scrolling the viewer', async () => {
  const { messages, window } = await capture({ contentType: 'application/pdf', nested: false });
  assert.deepEqual(messages.map(message => message.type), ['PAGE_CAPTURE_PDF']);
  assert.equal(window.scrollY, 47);
});

test('nested page captures all rows, header once, and restores styles and scroll', async () => {
  const { messages, panel, sticky } = await capture();
  assert.equal(messages[0].height, 2375);
  const tiles = messages.filter(m => m.type === 'PAGE_CAPTURE_TILE');
  assert.equal(tiles.length, 4);
  let bottom = 0;
  for (const region of tiles.flatMap(t => t.regions)) {
    assert.equal(region.y, bottom, 'regions must cover output without gaps or overlap');
    bottom += region.height;
    assert.ok(region.sy >= 0 && region.sy + region.height <= 800);
  }
  assert.equal(bottom, 2375);
  assert.equal(panel.scrollTop, 123);
  assert.equal(panel.getAttribute('style'), 'color: red');
  assert.equal(sticky.getAttribute('style'), 'color: red');
  assert.equal(messages.at(-1).type, 'PAGE_CAPTURE_COMPLETE');
});

test('fractional header and footer keep continuous output', async () => {
  const { messages } = await capture({ fractional: true });
  let bottom = 0;
  for (const r of messages.filter(m => m.regions).flatMap(m => m.regions)) {
    assert.equal(r.y, bottom);
    bottom += r.height;
  }
  assert.equal(bottom, messages[0].height);
});

test('ordinary document capture retains window scrolling', async () => {
  const { messages, window } = await capture({ nested: false });
  assert.equal(messages[0].height, 2100);
  assert.deepEqual(messages.filter(m => m.type === 'PAGE_CAPTURE_TILE').map(m => m.y), [0, 800, 1300]);
  assert.equal(window.scrollY, 47);
});

test('small scrollable panels are not mistaken for the page', async () => {
  const { messages } = await capture({ smallPanel: true });
  assert.equal(messages[0].height, 800);
  assert.equal(messages[0].rows, 1);
});

test('capture failure restores original scroll position and styles', async () => {
  const { messages, panel, sticky } = await capture({ failTile: true });
  assert.equal(messages.at(-1).type, 'PAGE_CAPTURE_FAILED');
  assert.equal(panel.scrollTop, 123);
  assert.equal(panel.getAttribute('style'), 'color: red');
  assert.equal(sticky.getAttribute('style'), 'color: red');
});

test('compositor crops at device scale and retains legacy full tile drawing', async () => {
  const calls = [];
  const sandbox = {
    chrome: { runtime: { onMessage: { addListener() {} } } },
    document: { createElement: () => ({ getContext: () => ({ drawImage: (...args) => calls.push(args) }) }) },
    Image: class { set src(value) { this.onload(); } }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync('offscreen.js', 'utf8'), sandbox);
  await sandbox.handleMessage({ type: 'OFFSCREEN_INIT', width: 1200, height: 3000, scale: 1.25 });
  await sandbox.handleMessage({ type: 'OFFSCREEN_DRAW_TILE', regions: [
    { sx: 0, sy: 91.75, width: 1200, height: 708, x: 0, y: 799.75 }
  ] });
  assert.deepEqual(calls[0].slice(1), [0, 115, 1500, 885, 0, 1000, 1500, 885]);
  await sandbox.handleMessage({ type: 'OFFSCREEN_DRAW_TILE', x: 0, y: 800 });
  assert.deepEqual(calls[1].slice(1), [0, 1000]);
});

test('PDF export moves breaks above text and preserves every row', async () => {
  const { exportPdf } = await import('../pdf-export.mjs');
  const { inflateSync } = require('node:zlib');
  const context = {
    fillRect() {},
    getImageData(x, y, width, height) {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        const row = y + Math.floor(i / width);
        data[i * 4] = row;
        if (row >= 138 && row <= 144) data[i * 4 + 1] = i % 2;
      }
      return { data };
    }
  };
  const blob = await exportPdf({ width: 100, height: 180, getContext: () => context });
  assert.equal(blob.type, 'application/pdf');
  const pdf = Buffer.from(await blob.arrayBuffer()).toString('latin1');
  assert.match(pdf, /\/Count 2 /);
  const images = [...pdf.matchAll(/\/Height (\d+) .*?\/FlateDecode \/Length (\d+) >>\nstream\n/g)];
  assert.deepEqual(images.map(match => Number(match[1])), [138, 42]);
  let row = 0;
  for (const match of images) {
    const start = match.index + match[0].length;
    const rgb = inflateSync(Buffer.from(pdf.slice(start, start + Number(match[2])), 'latin1'));
    for (let i = 0; i < rgb.length; i += 300) assert.equal(rgb[i], row++);
  }
  assert.equal(row, 180);
});

test('PDF input is saved unchanged and a non-PDF response is rejected', async () => {
  const { exportPdf } = await import('../pdf-export.mjs');
  const source = '%PDF-1.4\nfixture\n%%EOF';
  const blob = await exportPdf(null, 'data:application/pdf,' + encodeURIComponent(source));
  assert.equal(await blob.text(), source);
  await assert.rejects(exportPdf(null, 'data:text/html,Oops'), /did not return a PDF/);
});

test('PDF export never emits scientific notation for full-page height transforms', async () => {
  const { exportPdf } = await import('../pdf-export.mjs');
  const context = {
    fillRect() {},
    getImageData(_x, _y, width, height) {
      return { data: new Uint8ClampedArray(width * height * 4) };
    }
  };
  // 1200px width previously triggered -1.1368683772161603e-13 on full pages.
  const blob = await exportPdf({ width: 1200, height: 1697, getContext: () => context });
  const pdf = Buffer.from(await blob.arrayBuffer()).toString('latin1');
  assert.doesNotMatch(pdf, /e-\d+ cm/);
});

test('offscreen assembles streamed vector PDF chunks and reports scale-aware canvas limit errors', async () => {
  let createdBlob = null;
  const revoked = [];
  const sandbox = {
    chrome: { runtime: { onMessage: { addListener() {} } } },
    Blob,
    TextEncoder,
    Uint8Array,
    atob,
    URL: {
      createObjectURL(blob) { createdBlob = blob; return 'blob:pdf-1'; },
      revokeObjectURL(url) { revoked.push(url); }
    },
    document: { createElement: () => ({ getContext: () => ({}) }) }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync('offscreen.js', 'utf8'), sandbox);

  await sandbox.handleMessage({ type: 'OFFSCREEN_PDF_STREAM_INIT' });
  await sandbox.handleMessage({
    type: 'OFFSCREEN_PDF_STREAM_CHUNK',
    data: Buffer.from('%PDF-1.7\nhello ').toString('base64'),
    base64Encoded: true
  });
  await sandbox.handleMessage({
    type: 'OFFSCREEN_PDF_STREAM_CHUNK',
    data: '%%EOF',
    base64Encoded: false
  });
  const finish = await sandbox.handleMessage({ type: 'OFFSCREEN_PDF_STREAM_FINISH' });
  assert.equal(finish.ok, true);
  assert.equal(finish.url, 'blob:pdf-1');
  assert.equal(createdBlob.type, 'application/pdf');
  assert.equal(await createdBlob.text(), '%PDF-1.7\nhello %%EOF');

  await assert.rejects(
    sandbox.handleMessage({ type: 'OFFSCREEN_INIT', width: 1440, height: 12000, scale: 3 }),
    /too large for 3x PNG.*Save as PDF/
  );
});

test('vector PDF prep unlocks scroll containers, anchors fixed bars, and restores everything cleanly', async () => {
  const backgroundSource = fs.readFileSync('background.js', 'utf8');
  const prepStart = backgroundSource.indexOf('async function prepareVectorPdfPage(captureId)');
  const captureStart = backgroundSource.indexOf('// Runs in an isolated world');
  const helperSource = backgroundSource.slice(prepStart, captureStart);

  const root = element({ height: 800, content: 800 });
  const panel = element({ height: 700, top: 100, content: 2400, overflow: 'auto', parent: root });
  panel.parentElement = root;
  panel.nodeType = 1;
  root.nodeType = 1;
  panel.scrollTop = 320;
  const fixedBar = element({ height: 60, top: 0, width: 1200, position: 'fixed', parent: root });
  fixedBar.nodeType = 1;
  let removedStyleTag = false;
  const head = { appendChild(node) { this.child = node; } };
  const window = {
    innerWidth: 1440, innerHeight: 800, scrollX: 0, scrollY: 50,
    scrollTo({ left, top }) { this.scrollX = left; this.scrollY = top; }
  };
  const sandbox = {
    window,
    globalThis: {},
    document: {
      contentType: 'text/html',
      title: 'Vector Test',
      scrollingElement: root,
      documentElement: root,
      head,
      createElement: () => ({ textContent: '', remove() { removedStyleTag = true; } }),
      querySelectorAll: (sel) => sel === 'img' ? [] : [root, panel, fixedBar]
    },
    getComputedStyle: (el) => el.computed,
    requestAnimationFrame: (cb) => cb(),
    setTimeout: (cb) => cb()
  };
  vm.createContext(sandbox);
  vm.runInContext(helperSource, sandbox);

  const info = await sandbox.prepareVectorPdfPage('cap-1');
  assert.deepEqual({ ...info }, { isPdf: false, title: 'Vector Test', viewportWidth: 1440, viewportHeight: 800 });
  assert.match(panel.getAttribute('style'), /overflow:visible/);
  assert.match(fixedBar.getAttribute('style'), /position:absolute/);
  assert.ok(head.child.textContent.includes('print-color-adjust: exact'));

  sandbox.restoreVectorPdfPage('cap-1');
  assert.equal(removedStyleTag, true);
  assert.equal(panel.getAttribute('style'), 'color: red');
  assert.equal(fixedBar.getAttribute('style'), 'color: red');
  assert.equal(panel.scrollTop, 320);
  assert.equal(window.scrollY, 50);
});
