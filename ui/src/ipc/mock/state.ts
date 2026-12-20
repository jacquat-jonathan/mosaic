// The mock's module state. Every mock module reads and reassigns it through `M` (an imported `let`
// can't be reassigned), so this file holds data only and imports nothing from the mock.

import type {
  AgentRun,
  CalendarSubscription,
  PlannerActivityEntry,
  PlannerEpic,
  PlannerEvent,
  PlannerTask,
  PlannerTodo,
  PlannerTodoSection,
  PlannerWorkSession,
  Proposal,
  RunSubject,
  Version,
  TemplateConfig,
} from "../types";
import type {
  commands,
  DesktopState,
  ReadOnlyReason,
  SkillStatus,
  SyncAccountView,
  SyncCalendarView,
  SyncConflictView,
  SyncLinkState,
  SyncLogEntry,
  Toolset,
} from "../bindings";

/** `bytes`: like core's `versions.bytes`, a binary file's content kept when it was moved to the
 *  Trash (history keeps no text of a binary file: its `content` is null). */
export type MockVersion = Version & { content: string | null; bytes?: string };

/** Changes made together: what they did, the bookmarks they replaced, for a replace the query a
 *  later batch must bring to join them and how many changes its batches asked for so far, and for a
 *  move to the Trash what it deleted (and its folders) or, for the undo of one, what that brought back. */
export interface MockOperation {
  summary: string;
  bookmarks: [string, string][];
  replace?: { query: string; made: number };
  trash?: { paths: string[]; folders: string[] };
  untrash?: string[];
}

/** The vault the mock starts with, holding the sample notes; any other root starts empty. */
export const DEFAULT_ROOT = "/mock/vault";

/** An event as the mock's calendar server has it. */
export type MockRemoteEvent = {
  uid: string;
  title: string;
  start: string;
  end: string;
  all_day: boolean;
  read_only: ReadOnlyReason | null;
};
/** A synced calendar, with what the server holds for it. */
export type MockSyncCalendar = SyncCalendarView & {
  remote: MockRemoteEvent[];
  /** The events the held-back report would delete, by id (the core's `StoredTrip::events`). */
  held: string[];
  /** The events whose deletion the person confirmed for the next pass: it deletes them only if
   *  every event it would delete is one of them, as the core's approval does. */
  approved: string[];
};
export type MockSyncAccount = Omit<SyncAccountView, "calendars" | "running" | "needs_client" | "unsendable"> & {
  calendars: MockSyncCalendar[];
  /** Whether "the Keychain" has the account's password or sign-in. The mock keeps no secret, only this. */
  secret: boolean;
  /** A pass of the account is held open (test hook `hold_pass`); `again`: one more was asked for meanwhile. */
  running: boolean;
  again: boolean;
  /** "Sync now" was chosen: the next pass that starts is the person's, and skips Mosaic's own wait. */
  person: boolean;
};
/** Where an event is synced, and what the server had when it was last looked at. */
export type MockSyncLink = {
  event_id: string;
  calendar_id: string;
  account_id: string;
  uid: string;
  state: SyncLinkState;
  read_only: ReadOnlyReason | null;
  pending: boolean;
  create_refused: boolean;
  /** The service can't take the change made in Mosaic (the core's queue-entry marker): its sentence. */
  unsendable: string | null;
  seen: string | null;
};
/** One vault's calendar accounts, as the planner database keeps them. */
export type MockSync = {
  accounts: MockSyncAccount[];
  links: MockSyncLink[];
  conflicts: SyncConflictView[];
  log: SyncLogEntry[];
  vaultCopy: boolean;
  nextId: number;
};
export const newMockSync = (): MockSync => ({
  accounts: [],
  links: [],
  conflicts: [],
  log: [],
  vaultCopy: false,
  nextId: 1,
});

/** Everything the mock keeps between calls, as fields so any mock module can reassign them. */
class MockState {
  /** Paths the app's own changes touched; the watcher reports them as one `vault-changed` (see `echo`). */
  readonly pendingEcho = new Set<string>();
  echoTimer: ReturnType<typeof setTimeout> | null = null;
  /** Off while the mock fills or swaps its own state, which no watcher would see. */
  echoing = true;
  opened = false;
  mockRoot = "/mock/vault";
  mockGeneration = 0;
  readonly templateConfigs = new Map<string, TemplateConfig>();
  bookmarks: string[] = ["Welcome.md"];
  updateBuilt = false;
  updateRunning = false;
  updateTimers: ReturnType<typeof setTimeout>[] = [];
  agentRules: { path: string; access: string }[] = [];
  tesseraPaused = false;
  tesseraMaxDepth = 3;
  tesseraMaxMinutes = 30;
  tesseraNotice: string | null = null;
  readonly tesseraPausedAgents: string[] = [];
  readonly tesseraRuns: AgentRun[] = [];
  /** Approved workflow definitions (path → content hash), as `workflow-approvals.json` keeps them. */
  readonly workflowApprovals = new Map<string, string>();
  /** Like a vault already used here before the upgrade: what's there at first look is approved. */
  approveExistingWorkflows = true;
  /** The subjects of waiting runs, by run id: a record doesn't keep the selected text. */
  readonly waitingSubjects = new Map<number, RunSubject>();
  /** Each with its proposed content and `base`, the file as the agent saw it (null: it didn't exist). */
  readonly proposals: (Proposal & { content: string | null; base: string | null })[] = [];
  plannerRevision = 0;
  plannerId = 0;
  readonly plannerWorkSessions: PlannerWorkSession[] = [];
  readonly plannerEvents: PlannerEvent[] = [];
  readonly plannerEventExceptions = new Map<string, { action: "cancelled" | "replaced"; replacement: string | null }>();
  readonly plannerEpics: PlannerEpic[] = [];
  readonly plannerTasks: PlannerTask[] = [];
  readonly plannerTodos: PlannerTodo[] = [];
  readonly plannerTodoSections: PlannerTodoSection[] = [];
  /** The Board's work-in-progress limits by status, like core's `board_columns` table. */
  readonly plannerColumnLimits = new Map<string, number>();
  readonly importedIcal = new Set<string>();
  readonly mockCalendarSubscriptions: CalendarSubscription[] = [
    {
      id: "mock-team",
      name: "Team calendar",
      color: "#7c6fd0",
      source_color: null,
      visible: true,
      refresh_minutes: 30,
      last_success: new Date().toISOString(),
      last_error: null,
      has_cache: true,
    },
  ];
  readonly plannerActivities: PlannerActivityEntry[] = [];
  /** Calendar accounts of the open vault (two-way sync). */
  sync: MockSync = newMockSync();
  /** The id of the owner's Google OAuth client, which the app keeps for every vault; never its secret. */
  syncGoogleClient: string | null = null;
  /** Whether "the Keychain" has that client's secret: the mock keeps no secret, only this. */
  syncGoogleClientSecret = false;
  /** The owner's Microsoft app registration (client id and tenant), which the app keeps for every vault; neither is a secret. */
  syncMicrosoftClient: { client_id: string; tenant: string } | null = null;
  /** Test hook: the next Microsoft sign-in is refused because an administrator has to approve the app (`AADSTS65001`). */
  syncAdminApproval = false;
  /** A Google or Microsoft sign-in that waits for the browser: how to end it. */
  syncSignIn: { finish(): void; cancel(): void } | null = null;
  /** Test hook: the next Google or Microsoft sign-in waits (as for a browser) instead of completing at once. */
  syncHoldSignIn = false;
  /** Test hook: a pass that is asked for stays running until `finish_pass`, as a real one takes time. */
  syncHoldPass = false;
  readonly versions: MockVersion[] = [];
  nextVersion = 1;
  /** Changes made together (a tag rename, a replace, an undo of either), by id: what they did, the
   *  bookmarks they replaced, and whether a later batch of a replace may join them. */
  readonly operations = new Map<number, MockOperation>();
  nextOperation = 1;
  /** The operation being made: the versions tracked meanwhile belong to it (like the core's `within_operation`). */
  operation: { id: number; summary: string } | null = null;
  chatRuns = 0;
  /**
   * Hidden (dot-prefixed) files, kept apart from `files` so every other mock command treats them as
   * outside the vault, like the core does (crates/mosaic-core/src/vault.rs, `list_shown` / `read_shown`).
   */
  readonly hiddenFiles = new Map<string, string>();
  readonly vaultPreferences = new Map<string, Record<string, unknown>>();
  /** What the window last reported open in its tabs (`report_open_notes`). */
  openNotes: { active: string | null; open: string[] } | null = null;
  mockDesktopState: DesktopState = { state: "not-configured" };
  mockDesktopTools: Toolset[] = [];
  mockSkillState: SkillStatus["state"] = "missing";
  commandTable: Map<string, [keyof typeof commands, string[]]> | null = null;
  /** Backup bundles made so far, by destination: a second one at the same place is refused. The
   *  passphrase of an encrypted one is checked and dropped, never kept. */
  readonly backups = new Map<string, { encrypted: boolean }>();
  /** What the mock's save dialog last answered for a backup, until a backup uses it. */
  backupDestination: { token: string; path: string; generation: string } | null = null;
}
/** The mock's state, shared by every mock module. */
export const M = new MockState();
