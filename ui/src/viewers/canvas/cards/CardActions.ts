import { createContext } from "react";

/**
 * What a card tells the editor: its text is taller than the card (it needs to be `needed` px tall),
 * a checkbox in its text was ticked (`setText`), or its PDF page was turned; each change is one step.
 */
export const CardActions = createContext<{
  onOverflow(id: string, needed: number): void;
  setText(id: string, text: string): void;
  setPage(id: string, page: number): void;
} | null>(null);
