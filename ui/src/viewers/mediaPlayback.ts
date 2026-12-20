// What every audio and video player in Mosaic shares (the media viewer and players embedded in
// notes): one plays at a time, keys reach the player, and a player that goes away lets go of the file.
// Imported only by lazily loaded code.

/** Marks Mosaic's players; starting one pauses the others. */
export const PLAYER_ATTR = "data-mosaic-player";

let solo = false;

/** Starts the "one player at a time" rule (once): `play` doesn't bubble, so it's caught on the way down. */
export function playOneAtATime() {
  if (solo) return;
  solo = true;
  document.addEventListener(
    "play",
    (event) => {
      const started = event.target;
      if (!(started instanceof HTMLMediaElement) || !started.hasAttribute(PLAYER_ATTR)) return;
      for (const other of document.querySelectorAll<HTMLMediaElement>(`[${PLAYER_ATTR}]`))
        if (other !== started && !other.paused) other.pause();
    },
    true,
  );
}

/**
 * Space, the arrow keys and the rest of the player's own keys stay with a focused player: the editor
 * around an embedded one, or a window shortcut, never acts on them. ⌘ and Ctrl shortcuts still
 * reach the app. Returns the cleanup.
 */
export function keepMediaKeys(container: HTMLElement): () => void {
  const keep = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey) return;
    if (!(event.target instanceof HTMLMediaElement)) return;
    event.stopPropagation();
  };
  container.addEventListener("keydown", keep);
  return () => container.removeEventListener("keydown", keep);
}

/** Stops a player for good and closes its connection to the file (a closed tab, a scrolled-away embed). */
export function releaseMedia(element: HTMLMediaElement) {
  element.pause();
  element.removeAttribute("src");
  // Loading nothing ends the old load, so WebKit stops asking for more of the file.
  try {
    element.load();
  } catch {
    // jsdom and a detached element may refuse: the element is already paused.
  }
}
