// The fake app update: a short build log played on timers.

import { M } from "./state";
import { emit } from "./events";

export function updateStatus() {
  return {
    version: "0.1.0",
    commit: "5320ff4",
    app_path: "/Applications/Mosaic.app",
    running: M.updateRunning,
    ready_to_install: M.updateBuilt,
    last_install_error: null,
    location_problem: null,
  };
}

/** Plays a short fake build log, so the update flow can be exercised in the browser. */
export function fakeUpdate() {
  M.updateRunning = true;
  const lines = [
    "$ git pull --ff-only",
    "Updating 5320ff4..9a1c2e7",
    "Fast-forward",
    "$ scripts/install.sh --build-only",
    "Lockfile is up to date, resolution step is skipped",
    "   Compiling mosaic-core v0.1.0",
    "   Compiling mosaic-app v0.1.0",
    "    Finished `release` profile [optimized] target(s) in 1m 42s",
    "        Built application at: target/release/bundle/macos/Mosaic.app",
    "BUILT_APP=/Users/you/Developer/mosaic/target/release/bundle/macos/Mosaic.app",
  ];
  M.updateTimers = lines.map((l, i) => setTimeout(() => emit("update-log", l), 250 * (i + 1)));
  M.updateTimers.push(
    setTimeout(
      () => {
        M.updateRunning = false;
        M.updateBuilt = true;
        emit("update-done", { ok: true, cancelled: false, error: null });
      },
      250 * (lines.length + 1),
    ),
  );
}

export function cancelFakeUpdate() {
  if (!M.updateRunning) return;
  M.updateTimers.forEach(clearTimeout);
  M.updateRunning = false;
  emit("update-log", "Cancelling…");
  emit("update-done", { ok: false, cancelled: true, error: "Update cancelled." });
}
