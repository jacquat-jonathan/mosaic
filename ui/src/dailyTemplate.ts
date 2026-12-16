// The planning template for daily notes: a note with the sections the ready-made workflows Morning plan
// ("## Today") and End of day ("## End of day") fill in (ui/src/workflows/gallery.ts). Settings ›
// Vault › Daily notes › "Use the planning template" creates it in the templates folder and makes it the
// daily template. It never overwrites a note: an existing one at that path is used as it is.

import { api } from "./ipc/api";
import { useVault } from "./state/vault";
import { defaultTemplateConfig } from "./templates";

export const PLANNING_TEMPLATE_NAME = "Daily planning";

export const PLANNING_TEMPLATE = `# {{title}}

{{weekday}}

## Today

## Notes

## End of day
`;

/** Where the planning template goes: the templates folder (Settings › Templates). */
export async function planningTemplatePath(): Promise<string> {
  let folder = defaultTemplateConfig().folder;
  try {
    folder = (await api.templateConfig()).folder;
  } catch {
    // The default folder.
  }
  folder = folder.replace(/^\/+|\/+$/g, "");
  return folder ? `${folder}/${PLANNING_TEMPLATE_NAME}.md` : `${PLANNING_TEMPLATE_NAME}.md`;
}

/** Creates the planning template unless a note is already at its path; returns the path and whether
 * it was created. */
export async function ensurePlanningTemplate(): Promise<{ path: string; created: boolean }> {
  const path = await planningTemplatePath();
  const existing = useVault.getState().entries.find((entry) => entry.path.toLowerCase() === path.toLowerCase());
  if (existing) return { path: existing.path, created: false };
  try {
    await api.create(path, PLANNING_TEMPLATE);
  } catch (e) {
    // Created meanwhile (another window, sync): it's there, and it's kept as it is.
    if ((e as { code?: string }).code !== "already_exists") throw e;
    return { path, created: false };
  }
  await useVault.getState().refresh();
  return { path, created: true };
}
