// A dialog that loads when it first opens (see lazyDialogs.tsx). If its code can't be loaded (a
// network or disk error in a dev server, a stale chunk after an update), the dialog closes and says so
// in the status bar, instead of the error unmounting the whole window. The next open tries again.
// Kept to state/ui, the error boundary and i18n so note windows can use it too
// (noteWindowSurface.test.ts).
import { type ComponentType, type LazyExoticComponent, lazy, Suspense, useEffect } from "react";
import { type MessageKey, t } from "../i18n";
import { useUi } from "../state/ui";
import { ErrorBoundary } from "./ErrorBoundary";

export interface LazyDialogSpec<P extends object> {
  load(): Promise<ComponentType<P>>;
  /** What failed, for the console. */
  logName: string;
  /** The status bar message when the code can't be loaded. */
  failed: MessageKey;
  /** Closes the dialog in its own state, so the stand-in stops rendering it. */
  close(): void;
  component: LazyExoticComponent<ComponentType<P>>;
}

const lazyOf = <P extends object>(load: () => Promise<ComponentType<P>>) =>
  lazy(() => load().then((component) => ({ default: component })));

export function lazyDialog<P extends object>(
  load: () => Promise<ComponentType<P>>,
  logName: string,
  failed: MessageKey,
  close: () => void,
): LazyDialogSpec<P> {
  return { load, logName, failed, close, component: lazyOf(load) };
}

function Failed<P extends object>({ spec }: { spec: LazyDialogSpec<P> }) {
  useEffect(() => {
    // A rejected lazy component stays rejected; a fresh one fetches again on the next open.
    spec.component = lazyOf(spec.load);
    spec.close();
    useUi.getState().showMessage({ text: t(spec.failed), tone: "error" });
  }, [spec]);
  return null;
}

export function LazyDialog<P extends object>({ spec, props }: { spec: LazyDialogSpec<P>; props: P }) {
  const Loaded = spec.component as ComponentType<P>;
  return (
    <ErrorBoundary logName={spec.logName} fallback={() => <Failed spec={spec} />}>
      <Suspense fallback={null}>
        <Loaded {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
