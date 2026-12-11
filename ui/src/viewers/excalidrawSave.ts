/**
 * When a drawing's changes are written out. Serialising a scene (embedded images included) on every
 * pointer move of a stroke is slow, so changes made while the pointer is down wait for it to come up
 * (at most `holdMs`, in case the pointer-up never arrives), and other changes (keys, paste, menus)
 * are batched for `delayMs`. `flush` writes what is waiting; `onWaiting` says when something starts
 * or stops waiting, so leaving the file or quitting can flush it first.
 */
export function saveQueue<T>(
  write: (scene: T) => void,
  { delayMs = 300, holdMs = 2000, onWaiting }: { delayMs?: number; holdMs?: number; onWaiting?(w: boolean): void } = {},
) {
  let waiting: { scene: T } | null = null;
  let pressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the oldest waiting change must be written, whatever the pointer does. */
  let deadline: number | null = null;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    deadline = null;
    const next = waiting;
    waiting = null;
    if (!next) return;
    onWaiting?.(false);
    write(next.scene);
  };
  const arm = () => {
    clearTimeout(timer);
    const now = Date.now();
    const due = pressed ? (deadline ?? now) : Math.min(now + delayMs, deadline ?? Number.POSITIVE_INFINITY);
    timer = setTimeout(flush, Math.max(0, due - now));
  };
  return {
    change(scene: T) {
      if (!waiting) {
        onWaiting?.(true);
        deadline = Date.now() + holdMs;
      }
      waiting = { scene };
      arm();
    },
    pointerDown() {
      pressed = true;
      if (waiting) arm();
    },
    pointerUp() {
      if (!pressed) return;
      pressed = false;
      flush();
    },
    flush,
  };
}
