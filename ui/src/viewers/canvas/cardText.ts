import { useLayoutEffect, type RefObject } from "react";

/**
 * Keeps a card's open text box in step with the card's text in the file. Every keystroke is sent to
 * the file as it is typed, so the box only differs from `text` when the file changed elsewhere (an
 * agent, another app, Reload): the box then takes the new text instead of writing the old one back
 * over it with the next keystroke. While the file has unsaved typing, a change on disk doesn't reach
 * the card at all; it goes to the conflict bar.
 */
export function useFollowText(ref: RefObject<HTMLTextAreaElement | null>, text: string) {
  useLayoutEffect(() => {
    const box = ref.current;
    if (box && box.value !== text) box.value = text;
  }, [ref, text]);
}
