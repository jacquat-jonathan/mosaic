import { useEffect } from "react";

/**
 * The planner's one polite live region: what a keyboard move did, in words, for someone who can't
 * see the item jump ("Design review moved to Thursday 14 May, 10:00 to 11:00"). It sits on the
 * document body, outside every view, so the Calendar and the Board open side by side still speak
 * once, and any other view can call `announce` too.
 */
export const PLANNER_ANNOUNCER_ID = "mosaic-planner-announcer";

let users = 0;

function region(): HTMLElement {
  const existing = document.getElementById(PLANNER_ANNOUNCER_ID);
  if (existing) return existing;
  const node = document.createElement("div");
  node.id = PLANNER_ANNOUNCER_ID;
  node.setAttribute("role", "status");
  node.setAttribute("aria-live", "polite");
  node.setAttribute("aria-atomic", "true");
  // Read, never seen: no stylesheet has to be loaded for it.
  Object.assign(node.style, {
    position: "absolute",
    width: "1px",
    height: "1px",
    margin: "-1px",
    padding: "0",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
    border: "0",
  });
  document.body.append(node);
  return node;
}

/** Says `message` to screen readers once the current speech is over. */
export function announce(message: string) {
  const node = region();
  // The same words twice in a row are a change too ("Can't move: read-only", again).
  node.textContent = node.textContent === message ? `${message}\u00a0` : message;
}

/**
 * Keeps the live region in the document while a view that announces is open: screen readers only
 * speak changes to a region they already know.
 */
export function usePlannerAnnouncer() {
  useEffect(() => {
    users++;
    region();
    return () => {
      users--;
      if (!users) document.getElementById(PLANNER_ANNOUNCER_ID)?.remove();
    };
  }, []);
}
