import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Catches an error thrown while rendering its children and shows `fallback` instead, so one bad file
 * or view can't unmount the whole window. The error is logged. `reset` renders the children again;
 * a change of `resetKey` (e.g. another file) does too.
 */
export class ErrorBoundary extends Component<
  {
    children: ReactNode;
    fallback(error: Error, reset: () => void): ReactNode;
    resetKey?: unknown;
    /** What failed, for the console (not shown). */
    logName?: string;
  },
  { error: Error | null; key: unknown }
> {
  state: { error: Error | null; key: unknown } = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(cause: unknown) {
    return { error: cause instanceof Error ? cause : new Error(String(cause)) };
  }

  static getDerivedStateFromProps(props: { resetKey?: unknown }, state: { error: Error | null; key: unknown }) {
    return Object.is(props.resetKey, state.key) ? null : { error: null, key: props.resetKey };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`Mosaic: ${this.props.logName ?? "view"} failed to render`, error, info.componentStack);
  }

  reset = () => this.setState({ error: null });

  render() {
    return this.state.error ? this.props.fallback(this.state.error, this.reset) : this.props.children;
  }
}
