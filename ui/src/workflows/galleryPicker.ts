import { errorMessage } from "../ipc/types";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { WORKFLOW_GALLERY } from "./gallery";
import { listUserTemplates } from "./userTemplates";

/** Lists the person's own templates ("Yours", saved with "Save as ready-made workflow…") above the
 * built-in ready-made workflows; picking one opens the workflow form filled in from it. */
export async function openWorkflowGallery() {
  const root = useVault.getState().vault?.root;
  const yours = await listUserTemplates().catch(() => []);
  if (useVault.getState().vault?.root !== root) return;
  useUi.getState().openPicker({
    title: "Start from a ready-made workflow",
    placeholder: "Find a ready-made workflow…",
    items: [
      ...yours.map((t) => ({ id: t.id, label: t.title, detail: t.description, group: "Yours", removable: true })),
      ...WORKFLOW_GALLERY.map((t) => ({
        id: t.id,
        label: t.title,
        detail: t.description,
        group: yours.length ? "Ready-made" : undefined,
      })),
    ],
    onPick: (item) => useUi.getState().openView("new-workflow", item.id),
    hint: yours.length
      ? "Opens the workflow form filled in. Change anything you like before you save it. ⌘⌫ removes one of yours."
      : "Opens the workflow form filled in. Change anything you like before you save it.",
    remove: {
      label: (item) => `Remove “${item.label}” from your ready-made workflows`,
      run: (item) => void removeUserTemplate(item.id.slice(item.id.indexOf(":") + 1), item.label),
    },
  });
}

/** Moves the template's note to the Trash after asking, then lists the gallery again. */
async function removeUserTemplate(path: string, title: string) {
  const root = useVault.getState().vault?.root;
  const ok = await useUi.getState().ask({
    title: `Remove “${title}” from your ready-made workflows?`,
    body: `Its note (${path}) will be moved to the Trash. Workflows you started from it are kept.`,
    confirmLabel: "Remove",
    danger: true,
  });
  if (useVault.getState().vault?.root !== root) return;
  if (ok) {
    try {
      if (!(await useVault.getState().remove(path))) return;
    } catch (e) {
      useUi.getState().showMessage({ text: errorMessage(e), tone: "error" });
      return;
    }
  }
  await openWorkflowGallery();
}
