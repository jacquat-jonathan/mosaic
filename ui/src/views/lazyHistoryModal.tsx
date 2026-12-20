// The file history dialog loads when it first opens (see lazyDialogs.tsx). Apart from the other
// stand-ins, because note windows show it too and must not import what only the main window uses
// (noteWindowSurface.test.ts).
import { lazy, Suspense } from "react";
import { useUi } from "../state/ui";

const History = lazy(() => import("./HistoryModal").then((m) => ({ default: m.HistoryModal })));

export function HistoryModal() {
  const open = useUi((s) => !!s.history);
  return open ? (
    <Suspense fallback={null}>
      <History />
    </Suspense>
  ) : null;
}
