import data from "./pdfData.json";

/**
 * pdf.js loads image decoders (JBIG2/CCITT fax, JPEG 2000, colour management), CMaps, standard
 * fonts and a CMYK profile at run time. vite.config.ts serves each pdfjs-dist folder named in
 * pdfData.json under `pdfjs/<folder>/`, minus its `skip` files (QuickJS runs scripts embedded in
 * PDFs, which the viewer never enables).
 */
export const PDFJS_DATA: Record<keyof typeof data, { folder: string; skip: string[] }> = data;

export type PdfDataOptions = Record<keyof typeof data, string>;

/** Absolute URLs (with the trailing slash pdf.js requires) for getDocument. */
export function pdfDataOptions(base: string): PdfDataOptions {
  const options = {} as PdfDataOptions;
  for (const [key, { folder }] of Object.entries(PDFJS_DATA))
    options[key as keyof PdfDataOptions] = new URL(`pdfjs/${folder}/`, base).href;
  return options;
}
