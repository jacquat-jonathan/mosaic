// "Run on this": starts a workflow on a note, selected text or a Board task. The menus and the command
// palette share the list, the question, the save and the start; runOnWatch.ts then reports on the run.

import { isHiddenPath } from "../hidden";
import { api } from "../ipc/api";
import { type Agent, type AgentRule, errorMessage, type RunSubject, type SubjectKind } from "../ipc/types";
import { isNoteWindow } from "../noteWindow";
import { useAttention } from "./attention";
import { watchRunOn } from "./runOnWatch";
import { type MenuItem, useUi } from "./ui";
import { useVault } from "./vault";
import { baseName } from "../paths";
import { sessionGeneration, vaultOperation } from "./vaultSession";
import { useWorkspace } from "./workspace";
import { t, tc } from "../i18n";

/** The workflows a person can run on this kind of item, by title. None in a note's own window:
 *  workflows are started, watched and reported on in the main window, and the host refuses a
 *  start from any other (`tessera_run_on` in src-tauri/src/surface.rs). */
export function workflowsFor(kind: SubjectKind): Agent[] {
  if (isNoteWindow()) return [];
  return useAttention
    .getState()
    .agents.filter((agent) => agent.run_on.includes(kind))
    .sort((a, b) => a.title.localeCompare(b.title));
}

/** Like `settings::path_key`: rules ignore letter case and Unicode form. */
/** A path as the backend matches folder rules (`path_key`): NFC-normalized and lower-cased. */
export const pathKey = (path: string) => path.normalize("NFC").toLowerCase().normalize("NFC");

/** Whether the backend would refuse this note as hidden: by a rule on it or on any folder above, or as a dotfile. */
export function hiddenFromAi(rules: AgentRule[], path: string): boolean {
  const key = pathKey(path);
  const covers = (rule: string) => !rule || key === rule || key.startsWith(`${rule}/`);
  return isHiddenPath(path) || rules.some((rule) => rule.access === "hidden" && covers(pathKey(rule.path)));
}

async function isHidden(subject: RunSubject): Promise<boolean> {
  if (subject.kind === "task") return false;
  // Unreadable rules don't block the menu: the backend checks again and refuses.
  const rules = await api.agentRules().catch((): AgentRule[] => []);
  return hiddenFromAi(rules, subject.path);
}

const noteTitle = (path: string) => `"${baseName(path).replace(/\.(md|markdown)$/i, "")}"`;

/** The item as messages name it. */
function subjectLabel(subject: RunSubject): string {
  if (subject.kind === "task") return subject.title ? `"${subject.title}"` : tc("what a workflow runs on", "a task");
  return subject.kind === "selection"
    ? tc("what a workflow runs on", "selected text in {note}", { note: noteTitle(subject.path) })
    : noteTitle(subject.path);
}

/** Asks the workflow's question, if it has one. `null` means the person cancelled. */
export async function askQuestion(agent: Agent): Promise<{ reply: string | null } | null> {
  if (!agent.ask) return { reply: null };
  const reply = await useUi.getState().askText({ title: agent.ask, value: "" });
  return reply === null ? null : { reply };
}

/** Saves the note's edits. False if the file still isn't what the person sees. */
async function saveNote(path: string): Promise<boolean> {
  const workspace = useWorkspace.getState();
  if (workspace.buffers[path]?.dirty) await workspace.save(path);
  const buffer = useWorkspace.getState().buffers[path];
  return !buffer || !(buffer.dirty || buffer.conflict || buffer.deleted || buffer.error);
}

/** The most characters of selected text a run takes, as `MAX_SELECTION_CHARS` in the backend. */
const MAX_SELECTION_CHARS = 20_000;

/** Why the backend would refuse this selected text, so the person hears it before the question. */
function selectionProblem(text: string): string | null {
  if (!text.trim()) return t("Select some text first.");
  // Characters, as Rust counts them, not UTF-16 units.
  return [...text].length > MAX_SELECTION_CHARS
    ? t("Select at most 20,000 characters, or run the workflow on the whole note.")
    : null;
}

/** Asks the question, saves the note and starts the workflow; messages say what happens to the run. */
export async function startRunOn(agent: Agent, subject: RunSubject): Promise<void> {
  if (!useVault.getState().vault?.root) return;
  const current = vaultOperation();
  // The activation the person chose the item in: a run started after a switch is refused.
  const generation = sessionGeneration();
  const fail = (text: string) => useUi.getState().showMessage({ text, tone: "error" });
  const problem = subject.kind === "selection" ? selectionProblem(subject.text) : null;
  if (problem) return fail(problem);

  const answer = await askQuestion(agent);
  if (!answer || !current()) return;
  if (subject.kind !== "task") {
    const saved = await saveNote(subject.path);
    if (!current()) return;
    if (!saved)
      return fail(
        t("Save {noteTitle} first: it has changes Mosaic couldn't save.", { noteTitle: noteTitle(subject.path) }),
      );
  }
  try {
    const { id, waiting } = await api.tesseraRunOn(agent.name, subject, answer.reply, generation);
    if (current()) watchRunOn(id, subjectLabel(subject), waiting);
  } catch (e) {
    if (current()) fail(errorMessage(e));
  }
}

/**
 * The "Run workflow" item for this note, selection or task, with the matching workflows as its submenu.
 * `prepare` runs once a workflow is chosen, before its question, and before leaving to set workflows up:
 * it returns the item to run on, or `null` to stay and start nothing.
 */
export async function runWorkflowItem(
  subject: RunSubject,
  prepare?: () => Promise<RunSubject | null>,
): Promise<MenuItem> {
  const label = t("Run workflow");
  const current = vaultOperation();
  if (await isHidden(subject)) return { label, disabled: true, detail: t("Hidden from AI") };
  const start = async (agent: Agent) => {
    const ready = prepare ? await prepare() : subject;
    if (ready && current()) await startRunOn(agent, ready);
  };
  const setUp = async () => {
    if (prepare && (!(await prepare()) || !current())) return;
    useUi.getState().openView("workflows");
  };
  const workflows = workflowsFor(subject.kind).map(
    (agent): MenuItem => ({
      label: agent.ask ? `${agent.title}…` : agent.title,
      action: () => {
        if (current()) void start(agent);
      },
    }),
  );
  return {
    label,
    children: [
      ...workflows,
      ...(workflows.length ? [{ label: "", separator: true }] : []),
      { label: t("Set up workflows…"), action: () => void setUp() },
    ],
  };
}

/** The same list in the picker, for the command palette. */
export async function pickWorkflow(subject: RunSubject): Promise<void> {
  const current = vaultOperation();
  const item = await runWorkflowItem(subject);
  if (!current()) return;
  if (item.disabled) {
    useUi.getState().showMessage({ text: t("This is hidden from AI, so workflows can't use it."), tone: "error" });
    return;
  }
  const choices = (item.children ?? []).filter((choice) => !choice.separator);
  useUi.getState().openPicker({
    placeholder: t("Run workflow on {subjectLabel}", { subjectLabel: subjectLabel(subject) }),
    items: choices.map((choice, index) => ({ id: String(index), label: choice.label })),
    onPick: ({ id }) => choices[Number(id)].action?.(),
  });
}
