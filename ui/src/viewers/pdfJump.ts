// A page to show in a PDF's viewer, asked for by a `[[file.pdf#page=N]]` link. The viewer of that
// PDF scrolls to the page once its document is loaded and clears the request.

import { create } from "zustand";

interface PdfJumps {
  /** Vault path → the page asked for (from 1); `seq` tells a repeat of the same page apart. */
  jumps: Record<string, { page: number; seq: number }>;
}

let seq = 0;

export const usePdfJumps = create<PdfJumps>(() => ({ jumps: {} }));

/** Asks the viewer of `path` (open now or opening) to show `page`. */
export function jumpToPdfPage(path: string, page: number) {
  seq += 1;
  usePdfJumps.setState((s) => ({ jumps: { ...s.jumps, [path]: { page, seq } } }));
}

/** The request for `path` was handled. */
export function clearPdfJump(path: string, handled: number) {
  usePdfJumps.setState((s) => {
    if (s.jumps[path]?.seq !== handled) return s;
    const { [path]: _, ...rest } = s.jumps;
    return { jumps: rest };
  });
}
