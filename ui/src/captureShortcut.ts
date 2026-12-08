// Quick capture's shortcut works from any app: the main window hands the `quick-capture` command's
// shortcut (Settings › Shortcuts) to the system through the backend (src-tauri/src/capture.rs).

import { commands, keysFor } from "./commands";
import { api } from "./ipc/api";
import { menuAccelerator } from "./menu";
import { useSettings } from "./state/settings";
import { useVault } from "./state/vault";

/** The accelerator for the quick capture shortcut that applies now, e.g. "Shift+Cmd+Space". */
export function captureAccelerator(): string | null {
  const command = commands().find((c) => c.id === "quick-capture");
  return menuAccelerator(command && keysFor(command));
}

/** Keeps the global shortcut in step with Settings › Shortcuts. Says once if the system refuses it. */
export function startCaptureShortcut(
  send: (accelerator: string | null) => Promise<unknown> = api.setCaptureShortcut,
): () => void {
  let sent: string | null | undefined;
  let warned: string | null | undefined;
  const sync = () => {
    const accelerator = captureAccelerator();
    if (accelerator === sent) return;
    sent = accelerator;
    send(accelerator).catch((e: unknown) => {
      if (warned === accelerator) return;
      warned = accelerator;
      const message = (e as { message?: string })?.message ?? String(e);
      useVault.getState().setError(message);
    });
  };
  sync();
  return useSettings.subscribe(sync);
}
