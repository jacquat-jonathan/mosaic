import { inTauri } from "../ipc/api";
import { useSettings } from "../state/settings";

let permission: Promise<boolean> | null = null;

/** Asks macOS once per launch; a refusal is kept until Mosaic restarts (change it in System Settings). */
function allowed(): Promise<boolean> {
  if (!inTauri || !useSettings.getState().nativeNotifications) return Promise.resolve(false);
  permission ??= (async () => {
    const plugin = await import("@tauri-apps/plugin-notification");
    if (await plugin.isPermissionGranted()) return true;
    return (await plugin.requestPermission()) === "granted";
  })().catch(() => false);
  return permission;
}

/** Shows a macOS notification. Resolves to whether it was handed to the system. */
export async function notifyNative(title: string, body?: string): Promise<boolean> {
  try {
    if (!(await allowed())) return false;
    const { sendNotification } = await import("@tauri-apps/plugin-notification");
    sendNotification(body ? { title, body } : { title });
    return true;
  } catch {
    return false;
  }
}

/** Whether the person is looking elsewhere: another app is in front, or the window is hidden. */
export function appInBackground(): boolean {
  if (typeof document === "undefined") return false;
  return document.hidden || !document.hasFocus();
}
