// @vitest-environment node
import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";

/** A one-page PDF showing a 16×16 CCITT G4 scan: a black square on white, scaled to the page. */
function scannedPdf() {
  const scan = Uint8Array.from("26a0bff2e7fffffff8ff001001".match(/../g)!, (h) => Number.parseInt(h, 16));
  const content = "q 100 0 0 100 0 0 cm /Im1 Do Q";
  const parts: (string | Uint8Array)[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (part: string | Uint8Array) => {
    parts.push(part);
    length += typeof part === "string" ? part.length : part.length;
  };
  const objects: (string | [string, Uint8Array])[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    [
      `<< /Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 16 /Rows 16 >> /Length ${scan.length} >>\nstream\n`,
      scan,
    ],
  ];
  push("%PDF-1.4\n");
  for (const [index, object] of objects.entries()) {
    offsets.push(length);
    push(`${index + 1} 0 obj\n`);
    if (typeof object === "string") push(object);
    else {
      push(object[0]);
      push(object[1]);
      push("\nendstream");
    }
    push("\nendobj\n");
  }
  const xref = length;
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  push(offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join(""));
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    const chunk = typeof part === "string" ? Uint8Array.from(part, (c) => c.charCodeAt(0)) : part;
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

test("scanned PDFs decode with the data folders the viewer bundles and points pdf.js at", async () => {
  const { pdfjs } = await import("./pdfEngine");
  const { PDFJS_DATA, pdfDataOptions } = await import("./pdfData");
  const url = pdfjs.GlobalWorkerOptions.workerSrc;
  if (!url.startsWith("/") || url.startsWith("/@fs/") || !existsSync(url))
    pdfjs.GlobalWorkerOptions.workerSrc = url.startsWith("/@fs/")
      ? url.slice(4)
      : path.resolve(process.cwd(), `.${url}`);
  // The viewer's URLs name `pdfjs/<folder>/`, which vite.config.ts serves from pdfjs-dist. Node's
  // PDF.js reads files, so map each URL to that folder on disk.
  const options = pdfDataOptions("http://app.test/");
  const onDisk = Object.fromEntries(
    Object.entries(options).map(([key, href]) => {
      const folder = PDFJS_DATA[key as keyof typeof PDFJS_DATA].folder;
      expect(href).toBe(`http://app.test/pdfjs/${folder}/`);
      return [key, `${path.resolve(process.cwd(), "node_modules/pdfjs-dist", folder)}/`];
    }),
  );
  expect(existsSync(`${onDisk.wasmUrl}jbig2.wasm`)).toBe(true);
  expect(existsSync(`${onDisk.wasmUrl}openjpeg.wasm`)).toBe(true);
  const pixel = async (extra: Record<string, string>) => {
    const loading = pdfjs.getDocument({ data: scannedPdf(), ...extra });
    try {
      const page = await (await loading.promise).getPage(1);
      const viewport = page.getViewport({ scale: 1 });
      type Canvas = { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
      const factory = (await loading.promise).canvasFactory as {
        create(width: number, height: number): Canvas;
        destroy(canvas: Canvas): void;
      };
      const canvas = factory.create(viewport.width, viewport.height);
      try {
        await page.render({ canvas: canvas.canvas, canvasContext: canvas.context, viewport }).promise;
        const at = (x: number, y: number) => Array.from(canvas.context.getImageData(x, y, 1, 1).data);
        return { centre: at(50, 50), corner: at(5, 5) };
      } finally {
        factory.destroy(canvas);
      }
    } finally {
      await loading.destroy();
    }
  };
  // Without the decoders the scan is dropped and the page stays blank.
  const blank = await pixel({});
  expect(blank.centre).toEqual(blank.corner);
  const scanned = await pixel(onDisk);
  expect(scanned.centre).not.toEqual(scanned.corner);
  expect([scanned.centre, scanned.corner]).toContainEqual([0, 0, 0, 255]);
});
