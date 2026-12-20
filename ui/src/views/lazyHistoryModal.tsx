// The file history dialog loads when it first opens (see lazyDialogs.tsx). Apart from the other
// stand-ins, because note windows show it too and must not import what only the main window uses
// (noteWindowSurface.test.ts).
import { msg } from "../i18n";
import { useUi } from "../state/ui";
import { LazyDialog, lazyDialog } from "./lazyDialog";

const History = lazyDialog<object>(
  () => import("./HistoryModal").then((m) => m.HistoryModal),
  "file history",
  msg("The file history couldn't be loaded. Try again."),
  () => useUi.getState().closeHistory(),
);

export function HistoryModal() {
  const open = useUi((s) => !!s.history);
  return open ? <LazyDialog spec={History} props={{}} /> : null;
}
