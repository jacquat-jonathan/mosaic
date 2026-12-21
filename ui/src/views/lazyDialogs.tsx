// Dialogs that are rarely open load when they first open, not with the window, which keeps the app's
// first load within its size budget (scripts/check-ui-bundle.mjs). Each stand-in renders nothing
// until the state that opens its dialog is set; the dialog's own module does the rest. A dialog whose
// code fails to load closes and says so (lazyDialog.tsx).
import { useFeedback } from "../feedback/store";
import { msg } from "../i18n";
import { hideReleaseHistory, useReleaseHistory } from "../state/releaseHistory";
import { useTour } from "../state/tour";
import { useUpdateFlow } from "../state/updates";
import { LazyDialog, lazyDialog } from "./lazyDialog";

export { HistoryModal } from "./lazyHistoryModal";

// Closing without closeTour(): a tour that never showed hasn't been seen.
const Tour = lazyDialog<object>(
  () => import("./FeatureTour").then((m) => m.FeatureTour),
  "feature tour",
  msg("The feature tour couldn't be loaded. Try again."),
  () => useTour.setState({ open: false }),
);
const Releases = lazyDialog<object>(
  () => import("./ReleaseHistory").then((m) => m.ReleaseHistory),
  "release notes",
  msg("The release notes couldn't be loaded. Try again."),
  hideReleaseHistory,
);
const Update = lazyDialog<object>(
  () => import("./UpdatePrompt").then((m) => m.UpdatePrompt),
  "update prompt",
  msg("The update details couldn't be loaded. Try again."),
  () => useUpdateFlow.setState({ prompt: false }),
);
const Feedback = lazyDialog<{ version: string }>(
  () => import("./FeedbackDialog").then((m) => m.FeedbackHost),
  "feedback form",
  msg("The feedback form couldn't be loaded. Try again."),
  () => useFeedback.getState().hide(),
);

export function FeatureTour() {
  const open = useTour((s) => s.open);
  return open ? <LazyDialog spec={Tour} props={{}} /> : null;
}

export function ReleaseHistory() {
  const open = useReleaseHistory((s) => s.open);
  return open ? <LazyDialog spec={Releases} props={{}} /> : null;
}

export function UpdatePrompt() {
  const open = useUpdateFlow((s) => s.prompt);
  return open ? <LazyDialog spec={Update} props={{}} /> : null;
}

export function FeedbackHost({ version }: { version: string }) {
  const open = useFeedback((s) => s.open);
  return open ? <LazyDialog spec={Feedback} props={{ version }} /> : null;
}
