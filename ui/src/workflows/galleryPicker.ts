import { errorMessage } from "../ipc/types";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { templateLabel, templateSummary, WORKFLOW_GALLERY } from "./gallery";
import { listUserTemplates } from "./userTemplates";
import { t } from "../i18n";

/** Lists the person's own templates ("Yours", saved with "Save as ready-made workflow…") above the
 * built-in ready-made workflows; picking one opens the workflow form filled in from it. */
export async function openWorkflowGallery() {
  const root = useVault.getState().vault?.root;
  const yours = await listUserTemplates().catch(() => []);
  if (useVault.getState().vault?.root !== root) return;
  useUi.getState().openPicker({
    title: t("Start from a ready-made workflow"),
    placeholder: t("Find a ready-made workflow…"),
    items: [
      ...yours.map((template) => ({
        id: template.id,
        label: template.title,
        detail: template.description,
        group: t("Yours"),
        removable: true,
      })),
      ...WORKFLOW_GALLERY.map((template) => ({
        id: template.id,
        label: templateLabel(template),
        // Typing the English name finds a translated one too.
        ...(templateLabel(template) === template.title ? {} : { english: template.title }),
        detail: templateSummary(template),
        group: yours.length ? t("Ready-made") : undefined,
      })),
    ],
    onPick: (item) => useUi.getState().openView("new-workflow", item.id),
    hint: yours.length
      ? t("Opens the workflow form filled in. Change anything you like before you save it. ⌘⌫ removes one of yours.")
      : t("Opens the workflow form filled in. Change anything you like before you save it."),
    remove: {
      label: (item) => t("Remove “{label}” from your ready-made workflows", { label: item.label }),
      run: (item) => void removeUserTemplate(item.id.slice(item.id.indexOf(":") + 1), item.label),
    },
  });
}

/** Moves the template's note to the Trash after asking, then lists the gallery again. */
async function removeUserTemplate(path: string, title: string) {
  const root = useVault.getState().vault?.root;
  const ok = await useUi.getState().ask({
    title: t("Remove “{title}” from your ready-made workflows?", { title }),
    body: t("Its note ({path}) will be moved to the Trash. Workflows you started from it are kept.", { path }),
    confirmLabel: t("Remove"),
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
