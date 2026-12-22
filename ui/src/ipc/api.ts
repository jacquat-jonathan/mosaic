// Typed access to the backend. Inside Tauri this goes through `invoke`. Development and test builds
// (the dev server, Playwright, Vitest) use the in-memory mock vault when run in a plain browser; a
// production build has no mock at all and, outside Tauri, shows an error (see `noBackend`).

import type {
  IndexProgress,
  UpdateDone,
  Written,
  AgentRule,
  ChatEvent,
  RunSubject,
  TagFile,
  Toolset,
  ReplaceQuery,
  ReplaceSelection,
} from "./types";
import { errorMessage, isCoreError } from "./types";
import {
  assetGeneration,
  vaultOperation,
  isCurrentSession,
  sessionGeneration,
  type VaultSession,
} from "../state/vaultSession";
import { commands, type MenuItemSync, type SpellcheckLanguage, type Trashed, type WorkflowApproval } from "./bindings";
import type { VaultPreferences } from "../state/vaultPreferences";
import type { TemplateConfig, TemplateRequest } from "./types";
import type {
  CreatePlannerEpic,
  CreatePlannerEvent,
  OccurrenceScope,
  CreatePlannerTask,
  CreatePlannerTodo,
  UpdatePlannerTodo,
  CreatePlannerWorkSession,
  IcalImportPreview,
  MovePlannerTask,
  PlannerChanged,
  PlannerTaskStatus,
  UpdatePlannerEpic,
  UpdatePlannerEvent,
  UpdatePlannerTask,
  UpdatePlannerWorkSession,
} from "./types";
import { t } from "../i18n";

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type Mock = typeof import("./mock");

/** The in-memory mock backend, once loaded. Development and test builds outside Tauri start loading
 *  it with this module; Vite replaces `import.meta.env.DEV` with false in a production build, so the
 *  mock and everything it imports are left out of the shipped app. */
let loadedMock: Mock | undefined;
const loadingMock = !inTauri && import.meta.env.DEV ? import("./mock").then((m) => (loadedMock = m)) : undefined;

/** A production build running outside Tauri: there is no backend, and main.tsx says so. */
export const noBackend = !inTauri && !import.meta.env.DEV;

function mock(): Promise<Mock> {
  return loadingMock ?? Promise.reject(new Error("Mosaic has no backend outside its app"));
}

/** The mock's commands, named like the real ones. Once the mock has loaded they call it directly,
 *  as a static import did, so the UI sees replies just as soon. */
function mockBackend(): typeof commands {
  type Command = (...args: unknown[]) => unknown;
  const names = Object.keys(commands) as (keyof typeof commands)[];
  return Object.fromEntries(
    names.map((name) => [
      name,
      (...args: unknown[]) =>
        loadedMock
          ? (loadedMock.mockCommands[name] as Command)(...args)
          : mock().then((m) => (m.mockCommands[name] as Command)(...args)),
    ]),
  ) as unknown as typeof commands;
}

/** The backend's commands, typed from Rust (./bindings.ts); the in-memory mock outside the app.
 *  Exported for modules that are loaded on demand and wrap their own commands (./calendarSync.ts). */
export const cmd: typeof commands = inTauri ? commands : mockBackend();

/** Adds a file from outside the vault (bytes sent raw, not as JSON). A taken name gets " 1", " 2"… */
async function importFile(path: string, bytes: Uint8Array, generation = sessionGeneration()): Promise<Written> {
  if (!inTauri)
    return (loadedMock ?? (await mock())).mockInvoke("import_file", { path, bytes, generation }) as Promise<Written>;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Written>("import_file", bytes, {
    headers: { "x-path": encodeURIComponent(path), "x-generation": generation },
  });
}

/** Rethrows a command's failure as an `Error` with a message for people, keeping the core's `code`
 *  (so `isCoreError` and `errorMessage` still work), with the first letter capitalized. */
function readableError(e: unknown): never {
  const message = errorMessage(e);
  throw Object.assign(new Error(message.charAt(0).toUpperCase() + message.slice(1)), {
    code: isCoreError(e) ? e.code : "invalid",
  });
}

// Commands that change a vault take the activation they are meant for (`sessionGeneration`), read
// when called unless the caller captured it earlier; the host refuses them in any other activation.

// Keep native activations in request order; a slow open cannot replace a newer backend workspace.
let opening: Promise<unknown> = Promise.resolve();
export const api = {
  openVault: (path: string) => {
    const next = opening.catch(() => {}).then(() => cmd.openVault(path));
    opening = next;
    return next;
  },
  indexHealth: (generation = sessionGeneration()) => cmd.indexHealth(generation),
  rebuildIndex: (generation = sessionGeneration()) => cmd.rebuildIndex(generation),
  currentVault: () => cmd.currentVault(),
  lastVault: () => cmd.lastVault(),
  createVault: (parent: string, name: string) => cmd.createVault(parent, name),
  recentVaults: () => cmd.recentVaults(),
  forgetVault: (path: string) => cmd.forgetVault(path),
  bookmarks: () => cmd.getBookmarks(),
  setBookmarks: (paths: string[], generation = sessionGeneration()) => cmd.setBookmarks(paths, generation),
  /** Tells the backend which files the tabs hold and which is in front, for agents' `get_open_notes`. */
  reportOpenNotes: (active: string | null, open: string[], generation = sessionGeneration()) =>
    cmd.reportOpenNotes(active, open, generation),
  /** Bookmarks all of `paths`, or removes them all when each is bookmarked; returns the stored list. */
  toggleBookmarks: (paths: string[], generation = sessionGeneration()) => cmd.toggleBookmarks(paths, generation),
  copy: (from: string, to: string, generation = sessionGeneration()) => cmd.copyPath(from, to, generation),
  importFile,
  list: (dir = "", recursive = false, includeHidden = false) => cmd.listDir(dir, recursive, includeHidden, false),
  /**
   * `dir` as the whole listing of the tree has it: its direct children, or everything inside it, in the
   * same order. Nothing for a folder the whole listing names without walking into (a linked folder, a
   * hidden one). What the tree is patched with (see `refreshPaths`).
   */
  listInTree: (dir: string, recursive: boolean, includeHidden: boolean) =>
    cmd.listDir(dir, recursive, includeHidden, true),
  read: (path: string) => cmd.readFile(path),
  /** A hidden file, view-only, while "Show hidden files and folders" is on (see hidden.ts). */
  readHidden: (path: string) => cmd.readHiddenFile(path),
  create: (path: string, content = "", generation = sessionGeneration()) => cmd.createFile(path, content, generation),
  templateConfig: () => cmd.templateConfig(),
  // The core serializes every field; `#[serde(default)]` only makes them optional when it reads.
  vaultPreferences: () => cmd.vaultPreferences() as Promise<VaultPreferences>,
  setVaultPreferences: (patch: Partial<VaultPreferences>, generation = sessionGeneration()) =>
    cmd.setVaultPreferences(patch, generation),
  setTemplateConfig: (config: TemplateConfig, generation = sessionGeneration()) =>
    cmd.setTemplateConfig(config, generation),
  templates: (path: string | null = null) => cmd.listTemplates(path),
  renderTemplate: (request: TemplateRequest) => cmd.renderTemplate(request),
  createNote: (request: TemplateRequest, generation = sessionGeneration()) => cmd.createNote(request, generation),
  templateStarters: () => cmd.templateStarters(),
  write: (path: string, content: string, expectedHash?: string | null, generation = sessionGeneration()) =>
    cmd.writeFile(path, content, expectedHash ?? null, generation),
  /** Adds text at the end of a note (on a new line), creating the note if it's missing. */
  append: (path: string, content: string, generation = sessionGeneration()) =>
    cmd.appendFile(path, content, generation),
  mkdir: (path: string, generation = sessionGeneration()) => cmd.makeDir(path, generation),
  rename: (from: string, to: string, generation = sessionGeneration()) => cmd.renamePath(from, to, generation),
  unfinishedRenames: () => cmd.unfinishedRenames(),
  /** Rewrites the links an unfinished move left pointing at the old name. */
  fixLinks: (id: number, generation = sessionGeneration()) => cmd.fixLinks(id, generation),
  remove: (path: string, generation = sessionGeneration()) => cmd.deletePath(path, generation),
  /** Moves several items to the Trash as one deletion (one Undo). */
  removeAll: (paths: string[], generation = sessionGeneration()) => cmd.deletePaths(paths, generation),
  absolutePath: (path: string) => cmd.absolutePath(path),
  /** Drag-out to Finder (dragOut.ts): adds, restores and forgets the tree drag's files. */
  dragOutAttach: (paths: string[]) => cmd.dragOutAttach(paths),
  dragOutDetach: () => cmd.dragOutDetach(),
  dragOutEnd: () => cmd.dragOutEnd(),
  /** `limit` hits after the first `offset` (at most `SEARCH_OFFSET_MAX`), best first. */
  search: (query: string, limit = 50, offset = 0) => cmd.search(query, limit, offset),
  /** Notes matching a structured query (crates/mosaic-core/src/query.rs). */
  query: (query: string) => cmd.queryNotes(query),
  /** Whether Claude Code is installed (and where). */
  chatCheck: () => cmd.chatCheck(),
  /** Sends a chat message (as `agent` from Agents/ if given); events arrive through `onChatEvent`. Returns the run id. */
  chatSend: (
    message: string,
    session: string | null,
    context: string[],
    active: string | null,
    agent: string | null,
    selection: { path: string; text: string } | null,
    model: string | null,
  ) => cmd.chatSend(message, session, context, active, agent, selection?.path ?? null, selection?.text ?? null, model),
  chatStop: (run: number) => cmd.chatStop(run),
  /** The agents in the vault's Agents/ folder. */
  agents: () => cmd.agents(),
  /** Mirrors the agents into the vault's .claude/skills/ for Claude Code. */
  mirrorAgents: (generation = sessionGeneration()) => cmd.mirrorAgents(generation),
  // Every workflow command is bound to the activation it is meant for, like the vault writes above.
  tesseraStatus: (generation = sessionGeneration()) => cmd.tesseraStatus(generation),
  /** Run now. `reply` answers the workflow's question: null if it wasn't asked, "" if left blank. */
  tesseraRun: (name: string, reply: string | null = null, generation = sessionGeneration()) =>
    cmd.tesseraRun(name, reply, generation),
  /** Runs a workflow on one item of the activation the person chose it in; it waits while the workflow is busy. */
  tesseraRunOn: (name: string, subject: RunSubject, reply: string | null, generation = sessionGeneration()) =>
    cmd.tesseraRunOn(name, subject, reply, generation),
  /** Cancels a run that is still waiting; refused once it has started. */
  tesseraCancelWaiting: (id: number, generation = sessionGeneration()) => cmd.tesseraCancelWaiting(id, generation),
  tesseraStop: (id: number, generation = sessionGeneration()) => cmd.tesseraStop(id, generation),
  tesseraTranscript: (id: number, generation = sessionGeneration()) => cmd.tesseraTranscript(id, generation),
  tesseraDismissNotice: (generation = sessionGeneration()) => cmd.tesseraDismissNotice(generation),
  tesseraTestEvent: (name: string, path: string, generation = sessionGeneration()) =>
    cmd.tesseraTestEvent(name, path, generation),
  tesseraPauseAll: (paused: boolean, generation = sessionGeneration()) => cmd.tesseraPauseAll(paused, generation),
  tesseraPauseAgent: (name: string, paused: boolean, generation = sessionGeneration()) =>
    cmd.tesseraPauseAgent(name, paused, generation),
  tesseraSetMaxChainDepth: (depth: number, generation = sessionGeneration()) =>
    cmd.tesseraSetMaxChainDepth(depth, generation),
  tesseraSetMaxRunMinutes: (minutes: number, generation = sessionGeneration()) =>
    cmd.tesseraSetMaxRunMinutes(minutes, generation),
  /** Workflow definitions that can't run on their own on this Mac until the person allows them. */
  tesseraPendingApprovals: (generation = sessionGeneration()) => cmd.tesseraPendingApprovals(generation),
  tesseraApprove: (items: WorkflowApproval[], generation = sessionGeneration()) =>
    cmd.tesseraApprove(items, generation),
  /** The daily note of `day` (2026-10-04), or null when it has none. */
  dailyNote: (day: string) => cmd.dailyNote(day),
  /** Each day's tasks from `from` to `to` (2026-10-04; at most 62 days), and overdue dated tasks. */
  days: (from: string, to: string, today: string) => cmd.days(from, to, today),
  /** Moves the open tasks of the last daily note before `day` into `path` (created with `newNote`). */
  carryOver: (day: string, path: string | null, newNote: string | null, generation = sessionGeneration()) =>
    cmd.carryOver(day, path, newNote, generation),
  /** Ticks or unticks the task on `line` of a note; `conflict` when that line changed. */
  setTask: (path: string, line: number, text: string, done: boolean, generation = sessionGeneration()) =>
    cmd.setTask(path, line, text, done, generation),
  setTaskWorkflow: (
    path: string,
    line: number,
    text: string,
    expectedState: string,
    next: string,
    generation = sessionGeneration(),
  ) => cmd.setTaskWorkflow(path, line, text, expectedState, next, generation),
  plannerSummary: (generation = sessionGeneration()) => cmd.plannerSummary(generation),
  plannerBoardColumns: (generation = sessionGeneration()) => cmd.plannerBoardColumns(generation),
  plannerSetColumnLimit: (status: PlannerTaskStatus, limit: number | null, generation = sessionGeneration()) =>
    cmd.plannerSetColumnLimit(status, limit, generation),
  plannerActivity: (entityKind: "epic" | "task" | "event", entityId: string, generation = sessionGeneration()) =>
    cmd.plannerActivity(entityKind, entityId, generation),
  plannerEpics: (includeArchived = false, includeTrashed = false, generation = sessionGeneration()) =>
    cmd.plannerEpics(includeArchived, includeTrashed, generation),
  plannerTasks: (includeArchived = false, includeTrashed = false, generation = sessionGeneration()) =>
    cmd.plannerTasks(includeArchived, includeTrashed, generation),
  createPlannerEpic: (input: CreatePlannerEpic, generation = sessionGeneration()) =>
    cmd.plannerCreateEpic(input, generation),
  updatePlannerEpic: (id: string, input: UpdatePlannerEpic, generation = sessionGeneration()) =>
    cmd.plannerUpdateEpic(id, input, generation),
  archivePlannerEpic: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerArchiveEpic(id, expectedRevision, generation),
  restorePlannerEpic: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerRestoreEpic(id, expectedRevision, generation),
  trashPlannerEpic: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerTrashEpic(id, expectedRevision, generation),
  createPlannerTask: (input: CreatePlannerTask, generation = sessionGeneration()) =>
    cmd.plannerCreateTask(input, generation),
  updatePlannerTask: (id: string, input: UpdatePlannerTask, generation = sessionGeneration()) =>
    cmd.plannerUpdateTask(id, input, generation),
  movePlannerTask: (id: string, input: MovePlannerTask, generation = sessionGeneration()) =>
    cmd.plannerMoveTask(id, input, generation),
  completePlannerTask: (
    id: string,
    expectedRevision: number,
    allowIncompleteSubtasks: boolean,
    futureSessions: "cancel" | "keep" = "cancel",
    generation = sessionGeneration(),
  ) => cmd.plannerCompleteTask(id, expectedRevision, allowIncompleteSubtasks, futureSessions, generation),
  /** Makes `taskId` wait on `blockedById`. Rejects with an Error (also carrying the core `code`)
   *  whose message can be shown as is, e.g. when it would make a loop. */
  plannerAddTaskDependency: (taskId: string, blockedById: string, generation = sessionGeneration()) =>
    cmd.plannerAddTaskDependency(taskId, blockedById, generation).catch(readableError),
  /** Stops `taskId` waiting on `blockedById`; nothing changes when it didn't. */
  plannerRemoveTaskDependency: (taskId: string, blockedById: string, generation = sessionGeneration()) =>
    cmd.plannerRemoveTaskDependency(taskId, blockedById, generation).catch(readableError),
  reopenPlannerTask: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerReopenTask(id, expectedRevision, generation),
  archivePlannerTask: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerArchiveTask(id, expectedRevision, generation),
  restorePlannerTask: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerRestoreTask(id, expectedRevision, generation),
  trashPlannerTask: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerTrashTask(id, expectedRevision, generation),
  /** Sets a Board task's reminder (an RFC 3339 instant), or clears it with null. */
  setPlannerTaskReminder: (
    id: string,
    expectedRevision: number,
    remindAt: string | null,
    generation = sessionGeneration(),
  ) => cmd.plannerSetTaskReminder(id, expectedRevision, remindAt, generation),
  plannerTodos: (generation = sessionGeneration()) => cmd.plannerTodos(generation),
  createPlannerTodo: (input: CreatePlannerTodo, generation = sessionGeneration()) =>
    cmd.plannerCreateTodo(input, generation),
  updatePlannerTodo: (id: string, input: UpdatePlannerTodo, generation = sessionGeneration()) =>
    cmd.plannerUpdateTodo(id, input, generation),
  movePlannerTodo: (
    id: string,
    expectedRevision: number,
    beforeId: string | null,
    sectionId: string | null = null,
    generation = sessionGeneration(),
  ) => cmd.plannerMoveTodo(id, expectedRevision, beforeId, sectionId, generation),
  deletePlannerTodo: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerDeleteTodo(id, expectedRevision, generation),
  clearCompletedPlannerTodos: (generation = sessionGeneration()) => cmd.plannerClearCompletedTodos(generation),
  plannerTodoSections: (generation = sessionGeneration()) => cmd.plannerTodoSections(generation),
  createPlannerTodoSection: (title: string, generation = sessionGeneration()) =>
    cmd.plannerCreateTodoSection(title, generation),
  updatePlannerTodoSection: (id: string, expectedRevision: number, title: string, generation = sessionGeneration()) =>
    cmd.plannerUpdateTodoSection(id, expectedRevision, title, generation),
  movePlannerTodoSection: (
    id: string,
    expectedRevision: number,
    beforeId: string | null,
    generation = sessionGeneration(),
  ) => cmd.plannerMoveTodoSection(id, expectedRevision, beforeId, generation),
  deletePlannerTodoSection: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerDeleteTodoSection(id, expectedRevision, generation),
  /** Sets a to-do's reminder (an RFC 3339 instant), or clears it with null. */
  setPlannerTodoReminder: (
    id: string,
    expectedRevision: number,
    remindAt: string | null,
    generation = sessionGeneration(),
  ) => cmd.plannerSetTodoReminder(id, expectedRevision, remindAt, generation),
  /** Days covered by each task's planned work sessions (the Board's timeline). */
  plannerTaskSpans: (generation = sessionGeneration()) => cmd.plannerTaskSpans(generation),
  plannerWorkSessions: (taskId: string | null = null, includeCancelled = false, generation = sessionGeneration()) =>
    cmd.plannerWorkSessions(taskId, includeCancelled, generation),
  createPlannerWorkSession: (input: CreatePlannerWorkSession, generation = sessionGeneration()) =>
    cmd.plannerCreateWorkSession(input, generation),
  updatePlannerWorkSession: (id: string, input: UpdatePlannerWorkSession, generation = sessionGeneration()) =>
    cmd.plannerUpdateWorkSession(id, input, generation),
  cancelPlannerWorkSession: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerCancelWorkSession(id, expectedRevision, generation),
  plannerCalendarRange: (from: string, to: string, generation = sessionGeneration()) =>
    cmd.plannerCalendarRange(from, to, generation),
  plannerEvents: (includeArchived = false, includeTrashed = false, generation = sessionGeneration()) =>
    cmd.plannerEvents(includeArchived, includeTrashed, generation),
  createPlannerEvent: (input: CreatePlannerEvent, generation = sessionGeneration()) =>
    cmd.plannerCreateEvent(input, generation),
  updatePlannerEvent: (id: string, input: UpdatePlannerEvent, generation = sessionGeneration()) =>
    cmd.plannerUpdateEvent(id, input, generation),
  archivePlannerEvent: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerArchiveEvent(id, expectedRevision, generation),
  restorePlannerEvent: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerRestoreEvent(id, expectedRevision, generation),
  trashPlannerEvent: (id: string, expectedRevision: number, generation = sessionGeneration()) =>
    cmd.plannerTrashEvent(id, expectedRevision, generation),
  cancelPlannerEventOccurrence: (
    seriesId: string,
    expectedRevision: number,
    occurrenceKey: string,
    generation = sessionGeneration(),
    scope: OccurrenceScope = "occurrence",
  ) => cmd.plannerCancelEventOccurrence(seriesId, expectedRevision, occurrenceKey, scope, generation),
  /** With scope "following", `input` (its repeat rule included) is the series from that occurrence on. */
  replacePlannerEventOccurrence: (
    seriesId: string,
    expectedRevision: number,
    occurrenceKey: string,
    input: CreatePlannerEvent,
    generation = sessionGeneration(),
    scope: OccurrenceScope = "occurrence",
  ) => cmd.plannerReplaceEventOccurrence(seriesId, expectedRevision, occurrenceKey, input, scope, generation),
  previewPlannerIcal: (
    content: string,
    sourceKind = "ics-file",
    fallbackTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    generation = sessionGeneration(),
  ) => cmd.plannerIcalPreview(sourceKind, content, fallbackTimezone, generation),
  importPlannerIcal: (
    preview: IcalImportPreview,
    selectedKeys: string[],
    allowDuplicates: boolean,
    generation = sessionGeneration(),
  ) => cmd.plannerIcalImport(preview, selectedKeys, allowDuplicates, generation),
  exportPlannerIcal: (generation = sessionGeneration()) => cmd.plannerIcalExport(generation),
  exportPlannerIcalFile: (path: string, generation = sessionGeneration()) =>
    cmd.plannerIcalExportFile(path, generation),
  exportPlanner: (format: "json" | "csv", generation = sessionGeneration()) => cmd.plannerExport(format, generation),
  exportPlannerFile: (format: "json" | "csv", path: string, generation = sessionGeneration()) =>
    cmd.plannerExportFile(format, path, generation),
  restorePlannerBackup: (path: string, generation = sessionGeneration()) => cmd.plannerRestoreBackup(path, generation),
  /** The system's save dialog for a new backup, shown by the host on this window. Null when the
   *  person cancelled; otherwise the place they chose, and the token `createBackup` takes for it.
   *  This page never names the place itself. */
  chooseBackupDestination: (name: string, encrypted: boolean) => cmd.backupChooseDestination(name, encrypted),
  /** Backs up the open vault to the place chosen under `token`: a new folder, or with a passphrase
   *  one new encrypted file. The token works once. The passphrase goes to the backend as this one
   *  argument and is kept nowhere on the way. */
  createBackup: (
    token: string,
    includePrivateState: boolean,
    passphrase: string | null,
    generation = sessionGeneration(),
  ) => cmd.backupCreate(token, includePrivateState, passphrase, generation),
  calendarSubscriptions: () => cmd.calendarSubscriptions(),
  addCalendarSubscription: (name: string, url: string, color: string, refreshMinutes: number) =>
    cmd.addCalendarSubscription(name, url, color, refreshMinutes),
  updateCalendarSubscription: (
    id: string,
    name: string,
    color: string,
    visible: boolean,
    refreshMinutes: number,
    url: string | null = null,
  ) => cmd.updateCalendarSubscription(id, name, color, visible, refreshMinutes, url),
  removeCalendarSubscription: (id: string) => cmd.removeCalendarSubscription(id),
  refreshCalendarSubscriptions: (force = false) => cmd.refreshCalendarSubscriptions(force),
  calendarOverlayRange: (
    from: string,
    to: string,
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  ) => cmd.calendarOverlayRange(from, to, timezone),
  /** Agents' proposals in folders under review: pending first, then recent decisions. */
  proposals: (includeDecided = false) => cmd.proposals(includeDecided),
  /** The proposed content (null for a deletion). */
  proposalContent: (id: number) => cmd.proposalContent(id),
  /** The file as it was when the agent proposed (to show what the person changed since). */
  proposalBase: (id: number) => cmd.proposalBase(id),
  /** `seen`: the proposal's `updated` the person reviewed; a newer version is refused with `conflict`. */
  acceptProposal: (
    id: number,
    force = false,
    content: string | null = null,
    seen: number | null = null,
    generation = sessionGeneration(),
  ) => cmd.acceptProposal(id, force, content, seen, generation),
  rejectProposal: (id: number, reason: string | null, seen: number | null = null, generation = sessionGeneration()) =>
    cmd.rejectProposal(id, reason, seen, generation),
  backlinks: (path: string) => cmd.backlinks(path),
  /** Every note and the links between notes, for the graph view. */
  linkGraph: () => cmd.linkGraph(),
  tags: () => cmd.tags(),
  /** What renaming the tag `from` to `to` would change; nothing is written. */
  previewTagRename: (from: string, to: string) => cmd.previewTagRename(from, to),
  /** Renames a tag in every note. `files` are the preview's: a note that changed since is skipped. */
  renameTag: (from: string, to: string, files: TagFile[], generation = sessionGeneration()) =>
    cmd.renameTag(from, to, files, generation),
  /** What a find and replace would change in the next batch of files after `after`; nothing is
   *  written. `found` is how many changes the earlier batches listed. */
  previewReplace: (query: ReplaceQuery, after: string | null = null, found = 0) =>
    cmd.previewReplace(query, after, found),
  /** Makes the chosen changes of a preview in a batch of files; one that changed since is skipped.
   *  `operation` is what an earlier batch of the same replace returned. */
  replaceInFiles: (
    query: ReplaceQuery,
    files: ReplaceSelection[],
    operation: number | null = null,
    generation = sessionGeneration(),
  ) => cmd.replaceInFiles(query, files, operation, generation),
  aliases: () => cmd.aliases(),
  cliInfo: () => cmd.cliInfo(),
  installCli: () => cmd.installCli(),
  aiSetupStatus: () => cmd.aiSetupStatus(),
  writeClaudeDesktopConfig: (tools: Toolset[]) => cmd.writeClaudeDesktopConfig(tools),
  removeClaudeDesktopEntry: () => cmd.removeClaudeDesktopEntry(),
  testMcpConnection: () => cmd.testMcpConnection(),
  skillStatus: () => cmd.skillStatus(),
  installSkill: () => cmd.installSkill(),
  removeSkill: () => cmd.removeSkill(),
  updateStatus: () => cmd.updateStatus(),
  checkUpdates: () => cmd.checkUpdates(),
  fileHistory: (path: string) => cmd.fileHistory(path),
  agentRules: () => cmd.getAgentRules(),
  printWindow: () => (inTauri ? cmd.printWindow() : Promise.resolve(window.print())),
  syncMenu: (items: MenuItemSync[]) => cmd.syncMenu(items),
  setMenuTexts: (texts: Record<string, string>) => cmd.setMenuTexts(texts),
  /** The global quick capture shortcut, as a menu accelerator ("Shift+Cmd+Space"); null: none. */
  setCaptureShortcut: (accelerator: string | null) => cmd.setCaptureShortcut(accelerator),
  showCapture: () => cmd.showCapture(),
  hideCapture: () => cmd.hideCapture(),
  /** The languages the Mac's spell checker offers (NSSpellChecker identifiers), preferred first. */
  spellcheckLanguages: () => cmd.spellcheckLanguages(),
  setSpellcheckLanguage: (choice: SpellcheckLanguage) => cmd.setSpellcheckLanguage(choice),
  /** Tells every window that the interface language changed; each saves what it can and reloads. */
  setInterfaceLanguage: (language: string) => cmd.setInterfaceLanguage(language),
  unlinkedMentions: (path: string) => cmd.unlinkedMentions(path),
  /** Notes related to `path` (links, co-citation, tags, folder, shared words), best first. */
  similarNotes: (path: string, limit = 10) => cmd.similarNotes(path, limit),
  linkMention: (source: string, line: number, text: string, target: string, generation = sessionGeneration()) =>
    cmd.linkMention(source, line, text, target, generation),
  setAgentRules: (rules: AgentRule[], generation = sessionGeneration()) => cmd.setAgentRules(rules, generation),
  versionContent: (id: number) => cmd.versionContent(id),
  restoreVersion: (path: string, id: number, expectedHash: string | null, generation = sessionGeneration()) =>
    cmd.restoreVersion(path, id, expectedHash, generation),
  aiActivity: () => cmd.aiActivity(null),
  undoChange: (id: number, generation = sessionGeneration()) => cmd.undoChange(id, generation),
  /** Undoes every change of one operation (a tag rename, a replace) together. */
  undoOperation: (id: number, generation = sessionGeneration()) => cmd.undoOperation(id, generation),
  startUpdate: () => cmd.startUpdate(),
  cancelUpdate: () => cmd.cancelUpdate(),
  finishUpdate: () => cmd.finishUpdate(),
  dismissInstallError: () => cmd.dismissInstallError(),
  /** Answers a quit or close request (`onQuitRequested`): heard it, then go ahead or stay open. */
  holdQuit: () => cmd.holdQuit(),
  finishQuit: (proceed: boolean) => cmd.finishQuit(proceed),
  /** Opens `path` in a window of its own, or brings the window it has to the front; the files that
   *  have a window now (src-tauri/src/note_windows.rs). */
  openNoteWindow: (path: string, generation = sessionGeneration()) => cmd.openNoteWindow(path, generation),
  /** The file this note window shows (none in any other window), and whether the app is renaming or
   *  moving it right now: asked again when the file is missing, to tell a rename from a deletion. */
  noteWindowFile: () => cmd.noteWindowPath(),
  /** Shows `path` where it belongs when that isn't this window: in the window of its own if it has
   *  one, or, asked by a note window, in the main window. False: this window shows it itself. */
  showNote: (path: string, generation = sessionGeneration()) => cmd.showNote(path, generation),
  /** Runs a registry command in the main window and brings it to the front. */
  runInMainWindow: (command: string) => cmd.runInMainWindow(command),
  /** Closes this note window, which has saved its note. `deleted`: because its file is gone. */
  closeNoteWindow: (deleted: boolean) => cmd.closeNoteWindow(deleted),
  /** Asks every note window to save and close: called with `start`, then again until none is open
   *  or one is kept. */
  closeNoteWindows: (start: boolean) => cmd.closeNoteWindows(start),
  /** Brings this window to the front, for a question the person must see. */
  raiseWindow: () => cmd.raiseWindow(),
};

/** Asks the user for a folder with the native dialog (or a prompt-free mock in the browser). */
export async function pickFolder(title = t("Open a folder as a vault")): Promise<string | null> {
  if (!inTauri) return import.meta.env.DEV ? "/mock/vault" : null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ directory: true, multiple: false, title });
  return typeof picked === "string" ? picked : null;
}

/** Preserve URL path separators so relative CSS, fonts and HTML resources stay within the grant. */
export async function assetUrl(path: string): Promise<string> {
  const { convertFileSrc } = await import("@tauri-apps/api/core");
  return convertFileSrc("", "mosaic-asset") + path.split("/").map(encodeURIComponent).join("/");
}

/** URL the webview can load for this activation only (images, PDFs, HTML resources). */
export async function fileUrl(path: string): Promise<string> {
  if (!inTauri) return await mockFileUrl(path);
  const current = vaultOperation();
  const resource = await cmd.assetPath(path, assetGeneration());
  if (!current()) throw new Error("Asset session changed");
  return assetUrl(resource);
}

/** Publishes a sanitized preview of `page` under a revocable token that reads only the page's folder
 * and the listed `resources`, served with `csp`. */
export async function htmlPreviewDocumentUrl(
  html: string,
  page: string,
  resources: string[],
  csp: string,
): Promise<string> {
  if (!inTauri) return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  const current = vaultOperation();
  const path = await cmd.htmlPreviewDocument(html, page, resources, csp, assetGeneration());
  if (!current()) throw new Error("Asset session changed");
  return assetUrl(path);
}

async function mockFileUrl(path: string): Promise<string> {
  const { mockInvoke } = loadedMock ?? (await mock());
  const raw = (await mockInvoke("read_raw", { path })) as string;
  return raw.startsWith("data:") ? raw : `data:text/plain;charset=utf-8,${encodeURIComponent(raw)}`;
}

/** Opens an http(s)/mailto URL in the default browser — only ever on an explicit user click. */
export async function openExternal(url: string): Promise<void> {
  if (!/^(https?|mailto):/i.test(url)) return;
  if (!inTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

export const onIndexHealth = (cb: (event: { root: string; health: import("./types").IndexHealth }) => void) =>
  listenTo<{ session?: VaultSession; root: string; health: import("./types").IndexHealth }>("index-health", (event) => {
    if (isCurrentSession(event.session)) cb(event);
  });

/** Subscribes to background indexing progress. Returns an unsubscribe function. */
export async function onIndexProgress(cb: (p: IndexProgress) => void): Promise<() => void> {
  if (!inTauri) {
    cb({ done: 0, total: 0, finished: true });
    return () => {};
  }
  const { listen } = await import("@tauri-apps/api/event");
  return listen<IndexProgress>("index-progress", (e) => {
    if (isCurrentSession(e.payload.session)) cb(e.payload);
  });
}

export interface VaultChanges {
  session?: VaultSession;
  paths: string[];
  /** Changed hidden paths, reported only while "Show hidden files and folders" is on. */
  hidden_paths?: string[];
  root_missing: boolean;
  /** Moves made through Mosaic among `paths`, as [from, to] (absent when there are none). */
  renames?: [string, string][];
  /** The watcher lost events: `paths` may be incomplete, so the tree is listed again in full. */
  rescan?: boolean;
}

/** Subscribes to changes made on disk outside the app. */
export async function onVaultChanged(cb: (c: VaultChanges) => void): Promise<() => void> {
  if (!inTauri) {
    const handler = (e: Event) => {
      const payload = (e as CustomEvent<VaultChanges>).detail;
      if (isCurrentSession(payload.session)) cb(payload);
    };
    window.addEventListener("mock-vault-changed", handler);
    return () => window.removeEventListener("mock-vault-changed", handler);
  }
  const { listen } = await import("@tauri-apps/api/event");
  return listen<VaultChanges>("vault-changed", (e) => {
    if (isCurrentSession(e.payload.session)) cb(e.payload);
  });
}

/** Streams the chat's answers: one event at a time, with the run it belongs to. */
export async function onChatEvent(cb: (run: number, event: ChatEvent) => void): Promise<() => void> {
  if (!inTauri) {
    const handler = (e: Event) => {
      const d = (e as CustomEvent<{ run: number; event: ChatEvent }>).detail;
      cb(d.run, d.event);
    };
    window.addEventListener("mock-chat-event", handler);
    return () => window.removeEventListener("mock-chat-event", handler);
  }
  const { listen } = await import("@tauri-apps/api/event");
  return listen<{ run: number; event: ChatEvent }>("chat-event", (e) => cb(e.payload.run, e.payload.event));
}

/** An agent (`open_in_app`) or `mosaic open` asked to see a note: its path, for the vault that is open. */
export const onOpenNote = (cb: (path: string) => void) =>
  listenTo<{ session?: VaultSession; path: string }>("open-note", (asked) => {
    if (isCurrentSession(asked.session)) cb(asked.path);
  });
export const onTesseraChanged = (cb: () => void) => listenTo<void>("tessera-changed", cb);
/** A run's transcript grew; fetch it with `api.tesseraTranscript` if it is shown. */
export const onTesseraTranscript = (cb: (run: number) => void) =>
  listenTo<{ run: number }>("tessera-transcript", (payload) => cb(payload.run));
/** The vault's history database changed: an agent proposed or withdrew a change, or one was decided. */
export const onHistoryChanged = (cb: () => void) =>
  listenTo<VaultSession | undefined>("history-changed", (session) => {
    if (isCurrentSession(session)) cb();
  });
export const onPlannerChanged = (cb: (change: PlannerChanged) => void) =>
  listenTo<PlannerChanged>("planner-changed", (change) => {
    if (isCurrentSession(change.session)) cb(change);
  });

/** Subscribes to changes of the app's settings file (e.g. an agent added a bookmark). */
export async function onSettingsChanged(cb: () => void): Promise<() => void> {
  if (!inTauri) {
    window.addEventListener("mock-settings-changed", cb);
    return () => window.removeEventListener("mock-settings-changed", cb);
  }
  const { listen } = await import("@tauri-apps/api/event");
  return listen("settings-changed", () => cb());
}

/** Opens a vault file with its default macOS application (explicit user action only). Programs,
 * installers and folders are refused by the backend. */
export async function openInDefaultApp(path: string): Promise<void> {
  if (!inTauri) return;
  await cmd.openInDefaultApp(path);
}

/** Shows a vault file (or the vault itself, with `""`) in Finder. */
export async function revealInFinder(path: string): Promise<void> {
  if (!inTauri) return;
  await cmd.revealInFinder(path);
}

/** Subscribes to backend events (or the mock's window events in the browser). */
export async function listenTo<T>(name: string, cb: (payload: T) => void): Promise<() => void> {
  if (!inTauri) {
    const handler = (e: Event) => cb((e as CustomEvent<T>).detail);
    window.addEventListener(`mock-${name}`, handler);
    return () => window.removeEventListener(`mock-${name}`, handler);
  }
  const { listen } = await import("@tauri-apps/api/event");
  return listen<T>(name, (e) => cb(e.payload));
}

/**
 * Subscribes to the events the host sends to this window (and to those it sends to every window).
 * `listenTo` hears what is sent to any window, which is wrong for a chosen menu item or a request to
 * save and close: only the window it was sent to must act on it.
 */
async function listenHere<T>(name: string, cb: (payload: T) => void): Promise<() => void> {
  if (!inTauri) return listenTo(name, cb);
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<T>(name, (e) => cb(e.payload));
}

/** A native menu item was chosen in this window; the payload is the command id (see src-tauri/src/menu.rs). */
export const onMenuCommand = (cb: (id: string) => void) => listenHere<string>("menu-command", cb);
/**
 * This window is asked to save what can be saved, then answer with `api.finishQuit`: "quit" when the
 * app is quitting (⌘Q, or the main window closing), "window" when only this note window is closing.
 */
export const onQuitRequested = (cb: (scope: "quit" | "window") => void) =>
  listenHere<"quit" | "window" | null>("quit-requested", (scope) => cb(scope === "window" ? "window" : "quit"));
/** Main window: the files that have a window of their own changed. */
export const onNoteWindowsChanged = (cb: (paths: string[]) => void) =>
  listenHere<{ session?: VaultSession; paths: string[] }>("note-windows-changed", (now) => {
    if (isCurrentSession(now.session)) cb(now.paths);
  });
/** Main window: a note window asks it to show a note or a view. */
export const onOpenInMain = (cb: (path: string) => void) =>
  listenHere<{ session?: VaultSession; path: string }>("open-in-main", (asked) => {
    if (isCurrentSession(asked.session)) cb(asked.path);
  });
/** Main window: a note window closed because its file was deleted. `trashed`: the window deleted
 *  it itself, and this is what the host recorded of that deletion (with the operation that undoes
 *  it); null when the file went some other way. */
export const onNoteWindowClosed = (cb: (path: string, trashed: Trashed | null) => void) =>
  listenHere<{ session?: VaultSession; path: string; trashed?: Trashed | null }>("note-window-closed", (closed) => {
    if (isCurrentSession(closed.session)) cb(closed.path, closed.trashed ?? null);
  });
/** Note window: its file was renamed or moved (a file, or a folder above it). */
export const onNoteWindowMoved = (cb: (from: string, to: string) => void) =>
  listenHere<[string, string]>("note-window-moved", ([from, to]) => cb(from, to));
/** Note window: its vault was opened again (reconnected), so it has a new activation. */
export const onVaultReactivated = (cb: () => void) => listenHere<void>("vault-reactivated", cb);
export const onUpdateLog = (cb: (line: string) => void) => listenTo<string>("update-log", cb);
export const onUpdateDone = (cb: (d: UpdateDone) => void) => listenTo<UpdateDone>("update-done", cb);
