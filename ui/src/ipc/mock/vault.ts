// Vault switching: what one vault owns, put aside and brought back when another opens, and the
// empty world tests reset to.

import { M, DEFAULT_ROOT, newMockSync } from "./state";
import { cancelEcho } from "./events";
import { files, dirs } from "./files";
import { resetNoteWindows } from "./noteWindows";

/** Everything one vault owns, like the core keeps per vault: its files, history and proposals,
 *  bookmarks and folder rules, planner database and workflow runs. App-wide state (updates, calendar
 *  subscriptions, chat) is shared, as in the app. Templates and preferences are already kept by root. */
function vaultState() {
  return {
    files: [...files],
    dirs: [...dirs],
    hiddenFiles: [...M.hiddenFiles],
    versions: [...M.versions],
    nextVersion: M.nextVersion,
    operations: [...M.operations],
    nextOperation: M.nextOperation,
    proposals: [...M.proposals],
    bookmarks: [...M.bookmarks],
    agentRules: [...M.agentRules],
    plannerRevision: M.plannerRevision,
    plannerWorkSessions: [...M.plannerWorkSessions],
    plannerEvents: [...M.plannerEvents],
    plannerEventExceptions: [...M.plannerEventExceptions],
    plannerEpics: [...M.plannerEpics],
    plannerTasks: [...M.plannerTasks],
    plannerTodos: [...M.plannerTodos],
    plannerTodoSections: [...M.plannerTodoSections],
    plannerColumnLimits: [...M.plannerColumnLimits],
    plannerActivities: [...M.plannerActivities],
    importedIcal: [...M.importedIcal],
    tesseraRuns: [...M.tesseraRuns],
    waitingSubjects: [...M.waitingSubjects],
    workflowApprovals: [...M.workflowApprovals],
    tesseraPausedAgents: [...M.tesseraPausedAgents],
    tesseraPaused: M.tesseraPaused,
    sync: M.sync,
  };
}
type VaultState = ReturnType<typeof vaultState>;
/** Like the app, a vault is named after its folder; the sample vault keeps its familiar name. */
export const vaultName = () =>
  M.mockRoot === DEFAULT_ROOT ? "Mock vault" : (M.mockRoot.split("/").pop() ?? M.mockRoot);
const otherVaults = new Map<string, VaultState>();
const refill = <T>(list: T[], items: T[]) => list.splice(0, list.length, ...items);
const refillMap = <K, V>(map: Map<K, V>, items: [K, V][]) => {
  map.clear();
  for (const [k, v] of items) map.set(k, v);
};
/** Puts the current vault's state aside and brings in `root`'s (empty the first time). */
export function switchVault(root: string) {
  if (root === M.mockRoot) return;
  cancelEcho();
  otherVaults.set(M.mockRoot, vaultState());
  const next = otherVaults.get(root);
  otherVaults.delete(root);
  M.echoing = false;
  refillMap(files, next?.files ?? []);
  dirs.clear();
  for (const d of next?.dirs ?? []) dirs.add(d);
  refillMap(M.hiddenFiles, next?.hiddenFiles ?? []);
  M.echoing = true;
  refill(M.versions, next?.versions ?? []);
  M.nextVersion = next?.nextVersion ?? 1;
  refillMap(M.operations, next?.operations ?? []);
  M.nextOperation = next?.nextOperation ?? 1;
  refill(M.proposals, next?.proposals ?? []);
  M.bookmarks = next?.bookmarks ?? [];
  M.agentRules = next?.agentRules ?? [];
  M.plannerRevision = next?.plannerRevision ?? 0;
  refill(M.plannerWorkSessions, next?.plannerWorkSessions ?? []);
  refill(M.plannerEvents, next?.plannerEvents ?? []);
  refillMap(M.plannerEventExceptions, next?.plannerEventExceptions ?? []);
  refill(M.plannerEpics, next?.plannerEpics ?? []);
  refill(M.plannerTasks, next?.plannerTasks ?? []);
  refill(M.plannerTodos, next?.plannerTodos ?? []);
  refill(M.plannerTodoSections, next?.plannerTodoSections ?? []);
  refillMap(M.plannerColumnLimits, next?.plannerColumnLimits ?? []);
  refill(M.plannerActivities, next?.plannerActivities ?? []);
  M.importedIcal.clear();
  for (const i of next?.importedIcal ?? []) M.importedIcal.add(i);
  refill(M.tesseraRuns, next?.tesseraRuns ?? []);
  refillMap(M.waitingSubjects, next?.waitingSubjects ?? []);
  refillMap(M.workflowApprovals, next?.workflowApprovals ?? []);
  refill(M.tesseraPausedAgents, next?.tesseraPausedAgents ?? []);
  M.tesseraPaused = next?.tesseraPaused ?? false;
  M.sync = next?.sync ?? newMockSync();
  M.mockRoot = root;
}

/** Isolated fixture world: unlike browser startup this contains no sample notes or planner state. */
export function resetMock() {
  resetNoteWindows();
  files.clear();
  M.hiddenFiles.clear();
  dirs.clear();
  M.templateConfigs.clear();
  M.vaultPreferences.clear();
  M.openNotes = null;
  M.versions.length = 0;
  M.proposals.length = 0;
  M.plannerTasks.length = 0;
  M.plannerTodos.length = 0;
  M.plannerTodoSections.length = 0;
  M.plannerColumnLimits.clear();
  M.plannerEpics.length = 0;
  M.plannerEvents.length = 0;
  M.plannerWorkSessions.length = 0;
  M.plannerActivities.length = 0;
  M.plannerEventExceptions.clear();
  M.importedIcal.clear();
  M.plannerRevision = 0;
  M.plannerId = 0;
  M.agentRules = [];
  M.bookmarks = [];
  M.nextVersion = 1;
  M.operations.clear();
  M.nextOperation = 1;
  M.operation = null;
  M.chatRuns = 0;
  M.mockCalendarSubscriptions.length = 0;
  M.sync = newMockSync();
  M.syncGoogleClient = null;
  M.syncGoogleClientSecret = false;
  M.syncMicrosoftClient = null;
  M.syncAdminApproval = false;
  M.syncSignIn?.cancel();
  M.syncSignIn = null;
  M.syncHoldSignIn = false;
  M.syncHoldPass = false;
  M.tesseraRuns.length = 0;
  M.waitingSubjects.clear();
  M.tesseraPausedAgents.length = 0;
  M.tesseraPaused = false;
  M.tesseraMaxDepth = 3;
  M.tesseraMaxMinutes = 30;
  M.tesseraNotice = null;
  M.workflowApprovals.clear();
  M.approveExistingWorkflows = true;
  M.backups.clear();
  M.backupDestination = null;
  M.opened = false;
  M.mockRoot = DEFAULT_ROOT;
  otherVaults.clear();
  cancelEcho();
  for (const timer of M.updateTimers) clearTimeout(timer);
  M.updateTimers = [];
  M.updateBuilt = false;
  M.updateRunning = false;
}
