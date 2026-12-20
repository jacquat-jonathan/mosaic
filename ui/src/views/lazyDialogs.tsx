// Dialogs that are rarely open load when they first open, not with the window, which keeps the app's
// first load within its size budget (scripts/check-ui-bundle.mjs). Each stand-in renders nothing
// until the state that opens its dialog is set; the dialog's own module does the rest.
import { lazy, Suspense } from "react";
import { useFeedback } from "../feedback/store";
import { useReleaseHistory } from "../state/releaseHistory";
import { useTour } from "../state/tour";
import { useUi } from "../state/ui";
import { useUpdateFlow } from "../state/updates";

const Tour = lazy(() => import("./FeatureTour").then((m) => ({ default: m.FeatureTour })));
const Releases = lazy(() => import("./ReleaseHistory").then((m) => ({ default: m.ReleaseHistory })));
const Update = lazy(() => import("./UpdatePrompt").then((m) => ({ default: m.UpdatePrompt })));
const History = lazy(() => import("./HistoryModal").then((m) => ({ default: m.HistoryModal })));
const Feedback = lazy(() => import("./FeedbackDialog").then((m) => ({ default: m.FeedbackHost })));

export function FeatureTour() {
  const open = useTour((s) => s.open);
  return open ? (
    <Suspense fallback={null}>
      <Tour />
    </Suspense>
  ) : null;
}

export function ReleaseHistory() {
  const open = useReleaseHistory((s) => s.open);
  return open ? (
    <Suspense fallback={null}>
      <Releases />
    </Suspense>
  ) : null;
}

export function UpdatePrompt() {
  const open = useUpdateFlow((s) => s.prompt);
  return open ? (
    <Suspense fallback={null}>
      <Update />
    </Suspense>
  ) : null;
}

export function HistoryModal() {
  const open = useUi((s) => !!s.history);
  return open ? (
    <Suspense fallback={null}>
      <History />
    </Suspense>
  ) : null;
}

export function FeedbackHost({ version }: { version: string }) {
  const open = useFeedback((s) => s.open);
  return open ? (
    <Suspense fallback={null}>
      <Feedback version={version} />
    </Suspense>
  ) : null;
}
