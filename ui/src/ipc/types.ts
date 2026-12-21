// Types the backend sends and accepts come from ./bindings.ts (generated from Rust); the names
// the UI used before stay as aliases. Event payloads below are not commands and stay hand-written.
import type * as B from "./bindings";

export type FileKind = B.FileKind;
export type Entry = B.Entry;
export type FileContent = B.FileContent_Serialize;
export type Written = B.Written_Serialize;
export type VaultInfo = B.VaultInfo_Serialize;
export type IndexHealth = B.IndexHealth;
export type RecentVault = B.RecentVault;
export type BackupCreated = B.BackupCreated;
export type CoreError = B.Error;
export type SearchHit = B.SearchHit;
export type SimilarNote = B.SimilarNote;
export type TaskRow = B.TaskRow;
export type ClaudeInfo = B.ClaudeInfo;
export type Agent = B.Agent;
export type AgentRun = B.AgentRun;
export type RunTranscript = B.RunTranscript;
export type TesseraStatus = B.TesseraStatus;
/** The kinds of item a workflow can be run on, and one such item. */
export type SubjectKind = B.SubjectKind;
export type SubjectRecord = B.SubjectRecord;
export type RunSubject = B.RunSubject;
export type RunOnStarted = B.RunOnStarted;
export type DayTask = B.DayTask;
export type Day = B.Day;
export type Days = B.Days;
export type CarryOver = B.CarryOver;
export type PlannerTaskStatus = B.TaskStatus;
export type PlannerSummary = B.PlannerSummary;
export type PlannerActivityEntry = B.ActivityEntry;
export type PlannerEpic = B.Epic;
export type PlannerTask = B.PlannerTask;
export type CreatePlannerEpic = B.CreateEpic;
export type UpdatePlannerEpic = B.UpdateEpic;
export type CreatePlannerTask = B.CreateTask;
export type UpdatePlannerTask = B.UpdateTask;
export type MovePlannerTask = B.MoveTask;
export type PlannerTodo = B.Todo;
export type PlannerTodoSection = B.TodoSection;
export type CreatePlannerTodo = B.CreateTodo;
export type UpdatePlannerTodo = B.UpdateTodo;
export type PlannerWorkSession = B.WorkSession;
export type PlannerTaskSpan = B.TaskSpan;
export type CreatePlannerWorkSession = B.CreateWorkSession;
export type UpdatePlannerWorkSession = B.UpdateWorkSession;
export type PlannerEvent = B.PlannerEvent;
export type CreatePlannerEvent = B.CreateEvent;
export type OccurrenceScope = B.OccurrenceScope;
export type UpdatePlannerEvent = B.UpdateEvent;
export type EventOccurrence = B.EventOccurrence;
export type CalendarWorkSession = B.CalendarWorkSession;
export type DueMarker = B.DueMarker;
export type DayWorkload = B.DayWorkload;
export type PlannerCalendarRange = B.CalendarRange;
export type IcalImportCandidate = B.IcalImportCandidate;
export type IcalImportPreview = B.IcalImportPreview;
export type IcalImportResult = B.IcalImportResult;
export type CalendarSubscription = B.SubscriptionView;
export type CalendarOverlayOccurrence = B.OverlayOccurrence;
export type CalendarOverlayRange = B.OverlayRange;
export type QueryRow = B.QueryRow_Serialize;
export type QueryResult = B.QueryResult_Serialize;
export type Backlink = B.Backlink;
export type LinkGraph = B.LinkGraph;
export type GraphNode = B.GraphNode;
export type GraphEdge = B.GraphEdge;
export type TagCount = B.TagCount;
export type TagFile = B.TagFile;
export type TagRenamePreview = B.TagRenamePreview;
export type TagRenamed = B.TagRenamed;
export type OperationUndone = B.OperationUndone;
export type Trashed = B.Trashed;
export type FailedLink = B.FailedLink;
export type ReplaceQuery = B.ReplaceQuery;
export type ReplaceMatch = B.ReplaceMatch;
export type ReplaceFile = B.ReplaceFile;
export type ReplacePreview = B.ReplacePreview;
export type ReplaceSelection = B.ReplaceSelection;
export type Replaced = B.Replaced;
export type Renamed = B.Renamed_Serialize;
export type UnfinishedRename = B.UnfinishedRename;
export type CliInfo = B.CliInfo;
export type AiSetupStatus = B.AiSetupStatus;
export type DesktopStatus = B.DesktopStatus;
export type ProbeResult = B.ProbeResult;
export type Toolset = B.Toolset;
export type SkillStatus = B.SkillStatus;
export type Registration = B.Registration;
export type RegistrationProblem = B.RegistrationProblem;
export type UpdateStatus = B.UpdateStatus;
export type Release = B.Release;
export type UpdateCheck = B.UpdateCheck;
export type Mention = B.Mention;
export type AgentRule = B.AgentRule;
export type Proposal = B.Proposal;
export type Version = B.Version_Serialize;
export type TemplateRule = B.TemplateRule;
export type TemplateConfig = B.TemplateConfig;
export type TemplateList = B.TemplateList;
export type TemplateRequest = B.TemplateRequest;
export type TemplatePreview = B.TemplatePreview;

// Mirrors of the serialized mosaic-core types.

export function isCoreError(e: unknown): e is CoreError {
  return typeof e === "object" && e !== null && "code" in e && "message" in e;
}

export function errorMessage(e: unknown): string {
  if (isCoreError(e)) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** What a chat answer is made of, as it streams in (crates/mosaic-core/src/chat.rs). */
export type ChatEvent = B.ChatEvent;

export interface PlannerChanged {
  session?: import("../state/vaultSession").VaultSession;
  root: string;
  revision: number;
  affected_ids: string[];
}

export interface IndexProgress {
  session?: import("../state/vaultSession").VaultSession;
  failed?: boolean;
  done: number;
  total: number;
  finished: boolean;
}

export interface UpdateDone {
  ok: boolean;
  cancelled: boolean;
  error: string | null;
}
