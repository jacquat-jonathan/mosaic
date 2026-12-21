import { create } from "zustand";
import { api, onUpdateDone, onUpdateLog } from "../ipc/api";

import type { UpdateCheck } from "../ipc/types";
import { errorMessage } from "../ipc/types";
import { launchPromptsAllowed } from "../launchPrompts";
import { appInBackground, notifyNative } from "../notifications/native";
import { leaveAllDrafts } from "./drafts";
import { useSettings } from "./settings";
import { useWorkspace } from "./workspace";
import { t } from "../i18n";

interface UpdateFlow {
  check: UpdateCheck | null;
  checking: boolean;
  checkError: string | null;
  log: string[];
  phase: "idle" | "running" | "built" | "failed" | "cancelled";
  error: string | null;
  /** The launch prompt for a newly found release is open. */
  prompt: boolean;
}
/** Progress outlives Settings, so closing the panel keeps the update and its log. */
export const useUpdateFlow = create<UpdateFlow>(() => ({
  log: [],
  phase: "idle",
  error: null,
  check: null,
  checking: false,
  checkError: null,
  prompt: false,
}));
const LOG_LIMIT = 2000;
export async function startUpdateListeners(): Promise<() => void> {
  const offLog = await onUpdateLog((line) =>
    useUpdateFlow.setState((state) => ({
      log: state.log.length >= LOG_LIMIT ? [...state.log.slice(-LOG_LIMIT + 1), line] : [...state.log, line],
    })),
  );
  const offDone = await onUpdateDone((done) => {
    useUpdateFlow.setState(
      done.ok
        ? { phase: "built", error: null }
        : done.cancelled
          ? { phase: "cancelled", error: null }
          : { phase: "failed", error: done.error },
    );
    if (done.ok && appInBackground()) {
      const version = useUpdateFlow.getState().check?.latest_version;
      void notifyNative(
        version ? t("Mosaic {version} is ready to install", { version }) : t("A Mosaic update is ready to install"),
        t("Restart Mosaic to switch to the new version."),
      );
    }
  });
  return () => {
    offLog();
    offDone();
  };
}

let checkRequest: Promise<void> | null = null;
/** Manual and automatic checks share one request and one visible result. */
export function checkForUpdates(): Promise<void> {
  if (checkRequest) return checkRequest;
  useUpdateFlow.setState({ checking: true, checkError: null });
  checkRequest = (async () => {
    try {
      useUpdateFlow.setState({ check: await api.checkUpdates() });
    } catch (cause) {
      useUpdateFlow.setState({ check: null, checkError: errorMessage(cause) });
    } finally {
      useUpdateFlow.setState({ checking: false });
      checkRequest = null;
    }
  })();
  return checkRequest;
}

export async function downloadUpdate() {
  if (["running", "built"].includes(useUpdateFlow.getState().phase)) return;
  useUpdateFlow.setState({ log: [], phase: "running", error: null });
  try {
    await api.startUpdate();
  } catch (cause) {
    useUpdateFlow.setState({ phase: "failed", error: errorMessage(cause) });
  }
}

/** Saves open notes, then quits so the downloaded build replaces this one. Resolves to an error message. */
export async function restartToUpdate(): Promise<string | null> {
  if (useUpdateFlow.getState().phase !== "built") return null;
  try {
    if (!(await leaveAllDrafts())) return null;
    if ((await useWorkspace.getState().flushAll()).length)
      return t("Some notes couldn't be saved. Resolve them first, then restart.");
    await api.finishUpdate();
    return null;
  } catch (cause) {
    // A download that can no longer be installed is dropped by the app: offer it again.
    const status = await api.updateStatus().catch(() => null);
    if (status && !status.ready_to_install && !status.running && useUpdateFlow.getState().phase === "built")
      useUpdateFlow.setState({ phase: "failed", error: null });
    return errorMessage(cause);
  }
}

/** Versions already announced by the launch prompt in this session, so "Later" isn't asked again daily. */
const announced = new Set<string>();
/** Whether the newest release found is the one "Skip this version" set aside. */
function latestSkipped() {
  const version = useUpdateFlow.getState().check?.latest_version;
  return !!version && version === useSettings.getState().skippedUpdateVersion;
}
/** Opens the launch prompt for a release found by an automatic check, unless it was skipped or already shown. */
function announce() {
  const { check, phase } = useUpdateFlow.getState();
  const version = check?.latest_version;
  if (!check?.update_available || !version || announced.has(version)) return;
  if (latestSkipped() || phase === "built") return;
  if (!launchPromptsAllowed()) return;
  announced.add(version);
  useUpdateFlow.setState({ prompt: true });
}
export function dismissUpdatePrompt() {
  useUpdateFlow.setState({ prompt: false });
}
export function skipUpdate() {
  const version = useUpdateFlow.getState().check?.latest_version;
  if (version) useSettings.getState().set("skippedUpdateVersion", version);
  dismissUpdatePrompt();
}

/** Check on launch and daily while open; downloading is a separate opt-in. Never installs. */
export function startAutomaticUpdates(): () => void {
  let stopped = false;
  let pending = false;
  let lastAttempt = 0;
  const tick = async () => {
    if (stopped || pending || !useSettings.getState().autoCheckUpdates) return;
    if (Date.now() - lastAttempt < 24 * 60 * 60 * 1000) return;
    pending = true;
    try {
      const status = await api.updateStatus();
      if (stopped || !useSettings.getState().autoCheckUpdates || !status.app_path) return;
      if (status.running || status.ready_to_install) {
        useUpdateFlow.setState({ phase: status.running ? "running" : "built" });
        return;
      }
      if (["running", "built"].includes(useUpdateFlow.getState().phase)) return;
      lastAttempt = Date.now();
      await checkForUpdates();
      if (!stopped) announce();
      if (
        !stopped &&
        useSettings.getState().autoCheckUpdates &&
        useSettings.getState().autoDownloadUpdates &&
        useUpdateFlow.getState().check?.update_available &&
        !latestSkipped() &&
        !status.location_problem
      )
        await downloadUpdate();
    } catch (cause) {
      lastAttempt = Date.now();
      if (!stopped) useUpdateFlow.setState({ checkError: errorMessage(cause) });
    } finally {
      pending = false;
    }
  };
  void tick();
  const interval = setInterval(() => void tick(), 60 * 60 * 1000);
  const unsubscribe = useSettings.subscribe((next, previous) => {
    if (next.autoCheckUpdates !== previous.autoCheckUpdates) {
      lastAttempt = 0;
      void tick();
    }
  });
  return () => {
    stopped = true;
    clearInterval(interval);
    unsubscribe();
  };
}
