// A4 in PDF points. Each page embeds one losslessly compressed RGB image.
const width = 595.28;
const height = 841.89;

async function compressRows(context, pixels, top, rows) {
  // Bound temporary RGBA allocations even on wide, high-DPI captures.
  let y = top;
  const stream = new ReadableStream({
    pull(controller) {
      const count = Math.min(128, top + rows - y);
      const { data } = context.getImageData(0, y, pixels, count);
      const rgb = new Uint8Array(pixels * count * 3);
      for (let i = 0, j = 0; i < data.length; i += 4) {
        rgb[j++] = data[i];
        rgb[j++] = data[i + 1];
        rgb[j++] = data[i + 2];
      }
      controller.enqueue(rgb);
      y += count;
      if (y === top + rows) controller.close();
    }
  });
  return new Response(stream.pipeThrough(new CompressionStream("deflate"))).blob();
}

// Prefer a blank scanline near the page bottom to avoid cutting through text.
function pageRows(context, pixels, top, remaining, limit) {
  if (remaining <= limit) return remaining;
  const depth = Math.min(160, Math.floor(limit * 0.08));
  if (!depth) return limit;
  const { data } = context.getImageData(0, top + limit - depth, pixels, depth);
  const colors = new Uint32Array(data.buffer);
  for (let row = depth - 1; row >= 0; row--) {
    const start = row * pixels;
    let changes = 0;
    for (let x = start + 1; x < start + pixels; x++) {
      if (colors[x] !== colors[x - 1] && ++changes > 4) break;
    }
    if (changes <= 4) return limit - depth + row + 1;
  }
  return limit;
}

export async function exportPdf(canvas, sourcePdfUrl) {
  if (sourcePdfUrl) {
    const response = await fetch(sourcePdfUrl, { credentials: "include" });
    if (!response.ok) throw new Error(`Could not open the PDF (HTTP ${response.status}).`);
    const file = await response.blob();
    if (!(await file.slice(0, 1024).text()).includes("%PDF-")) {
      throw new Error("The page did not return a PDF.");
    }
    return file.slice(0, file.size, "application/pdf");
  }

  const context = canvas.getContext("2d");
  context.globalCompositeOperation = "destination-over";
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);

  const parts = [];
  const offsets = [0];
  let size = 0;
  // All structural strings are ASCII, so string lengths are byte offsets.
  function append(part) {
    parts.push(part);
    size += typeof part === "string" ? part.length : part.size;
  }
  function object(dictionary, stream) {
    const id = offsets.length;
    offsets.push(size);
    append(`${id} 0 obj\n<< ${dictionary}`);
    if (stream) {
      append(` /Length ${stream.size} >>\nstream\n`);
      append(stream);
      append("\nendstream");
    } else {
      append(" >>");
    }
    append("\nendobj\n");
    return `${id} 0 R`;
  }

  const rows = Math.max(1, Math.round(canvas.width * height / width));
  const slices = [];
  for (let top = 0; top < canvas.height;) {
    const lines = pageRows(context, canvas.width, top, canvas.height - top, rows);
    slices.push({ top, lines });
    top += lines;
  }

  append("%PDF-1.4\n");
  object("/Type /Catalog /Pages 2 0 R");
  // Each sheet contributes an image, a content stream and a page object.
  const pages = slices.map((_, i) => `${5 + 3 * i} 0 R`);
  object(`/Type /Pages /Count ${pages.length} /Kids [${pages.join(" ")}] /MediaBox [0 0 ${width} ${height}]`);

  for (const { top, lines } of slices) {
    const data = await compressRows(context, canvas.width, top, lines);
    const image = object(`/Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${lines} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, data);
    const h = height * lines / rows;
    const y = Math.abs(height - h) < 1e-6 ? 0 : height - h;
    const commands = `q\n${width} 0 0 ${Number(h.toFixed(4))} 0 ${Number(y.toFixed(4))} cm\n/Shot Do\nQ\n`;
    const content = object("", new Blob([commands]));
    object(`/Type /Page /Parent 2 0 R /Resources << /XObject << /Shot ${image} >> >> /Contents ${content}`);
  }

  const xref = size;
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) append(`${String(offset).padStart(10, "0")} 00000 n \n`);
  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}
