import { useUi } from "../state/ui";
import { WORKFLOW_GALLERY } from "./gallery";

/** Lists the ready-made workflows; picking one opens the workflow form filled in from it. */
export function openWorkflowGallery() {
  useUi.getState().openPicker({
    title: "Start from a ready-made workflow",
    placeholder: "Find a ready-made workflow…",
    items: WORKFLOW_GALLERY.map((t) => ({ id: t.id, label: t.title, detail: t.description })),
    onPick: (item) => useUi.getState().openView("new-workflow", item.id),
    hint: "Opens the workflow form filled in. Change anything you like before you save it.",
  });
}
