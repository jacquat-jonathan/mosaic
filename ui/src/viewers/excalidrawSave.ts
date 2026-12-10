/**
 * When a drawing's changes are written out. Serialising a scene (embedded images included) on every
 * pointer move of a stroke is slow, so changes made while the pointer is down wait for it to come up,
 * and other changes (keys, paste, menus) are batched for a moment. `flush` writes what is waiting.
 */
export function saveQueue<T>(write: (scene: T) => void, delayMs = 300) {
  let waiting: { scene: T } | null = null;
  let pressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const next = waiting;
    waiting = null;
    if (next) write(next.scene);
  };
  return {
    change(scene: T) {
      waiting = { scene };
      clearTimeout(timer);
      if (!pressed) timer = setTimeout(flush, delayMs);
    },
    pointerDown() {
      pressed = true;
      clearTimeout(timer);
    },
    pointerUp() {
      pressed = false;
      flush();
    },
    flush,
  };
}
