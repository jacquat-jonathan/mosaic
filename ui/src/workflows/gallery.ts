// Ready-made workflows: starting points the person picks in "Start from a ready-made workflow…".
// Picking one only fills the workflow form; nothing is saved, approved or run until the person saves
// it there, like any workflow they write themselves (docs/WORKFLOW_POLICY.md). No template turns on
// shell commands: the dev-server one says it needs them, and the person switches them on.

import type { SubjectKind } from "../ipc/types";
import { msg, t, type MessageKey } from "../i18n";
import { PLANNER_SCOPE } from "../views/workflowPresentation";

/** In `mayChange`: the vault's daily-notes folder (Settings › Editor & files), filled in when picked. */
export const DAILY_FOLDER = "{daily notes folder}";

export interface WorkflowTemplate {
  id: string;
  /** Written as the new workflow's name. A built-in one's is English (vault content) and a message
   *  key too: `templateLabel` shows it in the interface's language. */
  title: string;
  /** One line, shown in the picker and written as the workflow's `description` (English for a
   *  built-in one, shown through `templateSummary`). */
  description: string;
  instructions: string;
  /** As the form writes it: `weekdays 08:30`, `fri 16:00`. */
  schedule?: string;
  /** `created in Inbox/`. */
  on?: string[];
  runOn?: SubjectKind[];
  ask?: string;
  /** Folders it may change without review (`DAILY_FOLDER` for the daily notes folder) and app-data
   * scopes (`planner:`). With `review`, only scopes: every file change is proposed for review. */
  mayChange: string[];
  review: boolean;
  /** Always off: the person turns shell commands on in the form when `needsShell` says so. */
  shell: false;
  /** Shown in the form: what the person has to do before saving, for it to work. */
  needsShell?: MessageKey;
  /** The person's own templates ("Yours"): the model and web access of the workflow it was saved from. */
  model?: string;
  web?: boolean;
  /** The person's own templates: the template's note in the vault. */
  path?: string;
}

/** The date block a workflow run gets at the top of its prompt. The same definition can also be used as
 * an MCP prompt or in a chat, which get no date block: each reference says what to do then. */
const DATE = "the date at the top of this prompt (if there is none, today's local date)";
const DAILY =
  "today's daily note (its path is at the top of this prompt; if it isn't there, tasks_by_day with from and to set to today gives the day's note, and if it has none, name it from get_vault_preferences: daily_folder and daily_format)";

export const WORKFLOW_GALLERY: readonly WorkflowTemplate[] = [
  {
    id: "morning-plan",
    title: msg("Morning plan"),
    description: msg(
      "Weekday mornings, adds a “Today” section to today's daily note: events, tasks due, blocked tasks.",
    ),
    schedule: "weekdays 08:30",
    mayChange: [DAILY_FOLDER],
    review: false,
    shell: false,
    instructions: `Plan my day in ${DAILY}.

1. Use ${DATE} as today.
2. Read today's calendar with get_planner_calendar (from and to: today): events and work sessions, in time order.
3. Read the Board with list_planner_tasks. Collect the tasks that are not done whose due_date is today or earlier (overdue), and the tasks in status blocked, with what they wait on (blocked_by).
4. Read the Markdown tasks due today or overdue with tasks_by_day (from and to: today).
5. Write the plan in the section "## Today" of today's daily note, as four parts:
   - "### Events": time and title.
   - "### Due or overdue": each task with its due date; overdue ones first.
   - "### Blocked": each blocked task and what it waits on.
   - "### Suggested order": a short numbered list of what to do first, fitting around the events.
   If the note already has a "## Today" heading (the planning template for daily notes makes an empty one), fill it: put the four parts under it, replace those parts if they are already there, and keep everything else under the heading as it is. If it has none, add the section right after the note's title. Create the note if it doesn't exist. Never add a second "## Today".
Change nothing else in the note and nothing on the Board.`,
  },
  {
    id: "end-of-day",
    title: msg("End of day"),
    description: msg(
      "Weekday evenings, lists in the daily note what changed today: notes, finished tasks, AI changes.",
    ),
    schedule: "weekdays 18:00",
    mayChange: [DAILY_FOLDER],
    review: false,
    shell: false,
    instructions: `Write an end-of-day summary in ${DAILY}.

1. Use ${DATE} as today.
2. Notes created or changed today: query with \`modified>=today sort:-modified\`. Leave out today's daily note itself.
3. Tasks finished today: list_planner_tasks, the tasks whose completed_at is today; and Markdown tasks ticked in today's notes (query \`task:done modified>=today\`).
4. What the AI changed today: list_ai_activity with since set to today's date, grouped by note, with who changed it (actor).
5. Write the summary in the section "## End of day" of today's daily note, as three parts: "### Notes", "### Done" and "### Changed by AI", each a short list. Link notes as [[Note name]]. If the note already has a "## End of day" heading (the planning template for daily notes makes an empty one), fill it: put the three parts under it, replace those parts if they are already there, and keep everything else under the heading as it is. If it has none, add the section at the end of the note. Create the note if it doesn't exist. Never add a second "## End of day".
Change nothing else.`,
  },
  {
    id: "weekly-review",
    title: msg("Weekly review"),
    description: msg(
      "Friday afternoons, writes Reviews/<year>-W<week>.md: done, still open, overdue, next week, questions.",
    ),
    schedule: "fri 16:00",
    mayChange: ["Reviews"],
    review: false,
    shell: false,
    instructions: `Write this week's review in the note Reviews/<YYYY>-W<ww>.md, using the ISO week given at the top of this prompt (if there is none, work it out from today's local date), for example Reviews/2026-W51.md. If it already exists, update it instead of making another.

1. Done this week: list_planner_tasks, the tasks with completed_at in this week (Monday to today); and notes changed this week (query \`modified>=today-7\`), the important ones only.
2. Still open: tasks not done, grouped by status (new, in-progress, in-qa, blocked).
3. Overdue: tasks not done whose due_date is before today, oldest first.
4. Next week: get_planner_calendar from next Monday to next Sunday (events and due_markers).
5. Finish with three reflection questions about this week, specific to what you found, for me to answer.
Link tasks' related notes as [[Note name]]. Write only in Reviews/.`,
  },
  {
    id: "inbox-triage",
    title: msg("Inbox triage"),
    description: msg(
      "When a note lands in Inbox/, adds tags and links to related notes and suggests a folder for it. Every change is reviewed.",
    ),
    on: ["created in Inbox/"],
    mayChange: [],
    review: true,
    shell: false,
    instructions: `Sort the new note in Inbox/ that started this run.

1. Read it with read_file.
2. Choose the folder it belongs in: look at the vault's folders (list_files) and at where similar notes are (search, query). Prefer an existing folder; never invent a deep new structure.
3. Choose up to three tags, reusing existing ones (list_tags).
4. Find up to five related notes (search, get_backlinks) and add a "Related" line with [[links]] to them at the end of the note.
5. Add the tags to its frontmatter.
6. Don't move the note yourself: your edits wait for my review, and a move of the same note can't be proposed while they do. End your reply with the folder you chose and why, so I can move it when I accept the edits. If the note needs no tags or links, propose the move instead with move_files (paths: the note, folder: the chosen one).
Don't rewrite the note's text. Every change you make is proposed to me for review.`,
  },
  {
    id: "meeting-tasks",
    title: msg("Meeting notes → tasks"),
    description: msg(
      "Run on a meeting note: turns its action items into Board tasks that link back, and lists them in the note.",
    ),
    runOn: ["note"],
    mayChange: [PLANNER_SCOPE],
    review: true,
    shell: false,
    instructions: `Turn the action items of this meeting note into Board tasks.

1. Read the note with read_file. Find the action items: things someone agreed to do, with an owner or a date when the note says so.
2. Check list_planner_tasks so you don't create a task that already exists.
3. For each new action item, create_planner_task with a short title, a due_date when the note gives one (relative dates count from the meeting's date, else from ${DATE}), and a description that starts with "From [[<meeting note name>]]" and quotes the item.
4. Add a section "## Tasks" at the end of the note listing each task's title and due date (a change proposed to me for review).
If there are no action items, change nothing and say so.`,
  },
  {
    id: "break-down-task",
    title: msg("Break down a task"),
    description: msg("Run on a Board task: splits it into sub-tasks with time estimates."),
    runOn: ["task"],
    mayChange: [PLANNER_SCOPE],
    review: true,
    shell: false,
    instructions: `Break the Board task this run was started on into sub-tasks.

1. Read it with get_planner_task. Find the sub-tasks it already has: list_planner_tasks, then keep the tasks whose parent_id is this task.
2. Split the work into 3 to 8 concrete steps, each finishable in one sitting.
3. Create each step with create_planner_task, parent_id set to the task, in order, with estimate_minutes. Don't repeat sub-tasks it already has.
4. Don't change the task itself. Reply with the steps and the total estimate.`,
  },
  {
    id: "stale-tasks",
    title: msg("Stale tasks"),
    description: msg(
      "Monday mornings, a report in Reviews/ of tasks stuck in progress, overdue, or blocked with no reason.",
    ),
    schedule: "mon 09:00",
    mayChange: ["Reviews"],
    review: false,
    shell: false,
    instructions: `Write a report of stale Board tasks in Reviews/<YYYY-MM-DD> Stale tasks.md, with today's date from ${DATE}. Report only: change no task.

Read the Board with list_planner_tasks and list:
1. In progress (status in-progress or in-qa) and untouched for 14 days or more (updated_at older than 14 days), with how long.
2. Overdue: not done, due_date before today, oldest first.
3. Blocked with no reason: status blocked, nothing in blocked_by and nothing in the description that says why.
For each task give its title, its epic (named by list_planner_epics) and dates, and one suggestion (finish, split, drop, or ask someone). If nothing is stale, write that in one line.`,
  },
  {
    id: "link-note",
    title: msg("Link this note"),
    description: msg("Run on a note: adds [[links]] to existing notes and tags, never rewrites its text."),
    runOn: ["note"],
    mayChange: [],
    review: true,
    shell: false,
    instructions: `Add links and tags to the note this run was started on.

1. Read it with read_file.
2. Get related notes with similar_notes (limit 20): each comes with its title, its first line (excerpt), whether it is already linked, and why it ranked (shared links, tags, folder, words).
3. Judge each candidate from its title and first line: keep the ones this note really talks about, skip ones already linked or only loosely related.
4. Also look for notes on the same topic that share no words with it (synonyms, another language, an acronym): compare its subject with the vault's note names (list_files) and aliases (list_aliases), read the first lines of likely ones with read_file, and search for its key words and names.
5. In this note only, link the first mention of each with [[Note name]] (or [[Note name|the words used]]), one patch_file per mention. A related note it never mentions gets one line at the end: "Related: [[Note name]]". Never change other notes.
6. Add up to three existing tags (list_tags) that fit to its frontmatter, with patch_file.
Never rewrite, reorder or remove the note's text; only add links and tags. Every change is proposed to me for review.`,
  },
  {
    id: "note-mind-map",
    title: msg("Note → mind map"),
    description: msg("Run on a note: draws a mind-map canvas of its headings and lists next to it."),
    runOn: ["note"],
    mayChange: [],
    review: true,
    shell: false,
    instructions: `Make a mind map of the note this run was started on.

1. Read it with read_file (and outline for its headings).
2. Create a canvas next to it, named "<note name> mind map.canvas" in the same folder, in JSON Canvas 1.0: the note's title as the central node (a file node pointing to the note), its headings around it, and its list items as children of their heading. Connect each child to its parent with an edge. Lay the branches out so no nodes overlap.
3. Check it with render, and fix and render again until it reads well.
Don't change the note itself. The canvas is proposed to me for review.`,
  },
  {
    id: "rewrite-selection",
    title: msg("Rewrite selection"),
    description: msg("Run on selected text: rewrites it shorter, clearer or more formal, in its note."),
    runOn: ["selection"],
    ask: "Shorter, clearer or more formal?",
    mayChange: [],
    review: true,
    shell: false,
    instructions: `Rewrite the selected text this run was started on, the way I answered (shorter, clearer or more formal; if I gave no answer, make it clearer).

1. Read its note with read_file and find the selected text in it.
2. Rewrite only that text. Keep its meaning, its language, its Markdown (links, emphasis, lists) and anything in it that I would need, such as names, numbers and dates.
3. Replace it in the note with patch_file. Change nothing else.
If the text isn't in the note any more, change nothing and say so. The change is proposed to me for review.`,
  },
  {
    id: "dev-server",
    title: msg("Start a dev server"),
    description: msg(
      "Run now: starts a project's development server in the background. Needs Shell commands, which you turn on before saving.",
    ),
    ask: "Which project folder (full path) and start command?",
    mayChange: [],
    review: true,
    shell: false,
    needsShell: msg(
      "This workflow needs Shell commands: turn them on below before you save it. Shell commands run as you, outside the vault too. Once a run has ended, Mosaic never stops the server it started: stop it yourself with the command the run reports.",
    ),
    instructions: `Start the development server I named when I started this run (a project folder given as a full path, and a start command such as \`npm run dev\`).

1. If I didn't give an absolute folder path and a command, ask for them in your reply and stop.
2. The run starts in an empty temporary folder, so \`cd\` to the project folder first. Start the server detached, with its output in a log file:
   \`cd "<folder>" && nohup <command> > /tmp/mosaic-dev-server.log 2>&1 & echo $!\`
3. Wait a few seconds, then read /tmp/mosaic-dev-server.log to check it started and find the address it serves on.
4. Reply with the URL, the process id (PID) and the log file, and tell me how to stop it: \`kill <PID>\`. Mosaic doesn't stop the server once this run has ended, so I must stop it myself.
Never change files in the vault or the project.`,
  },
];

/** A template's name as the interface shows it: built-in ones are translated, the person's own are not. */
export const templateLabel = (template: WorkflowTemplate) =>
  template.path === undefined ? t(template.title as MessageKey) : template.title;
/** A template's one line as the interface shows it. */
export const templateSummary = (template: WorkflowTemplate) =>
  template.path === undefined ? t(template.description as MessageKey) : template.description;

export const galleryWorkflow = (id: string) => WORKFLOW_GALLERY.find((t) => t.id === id);

/** The template's `mayChange` with the daily notes folder filled in. In the vault root, the daily notes
 * folder would be the whole vault: then every change is reviewed. */
export function templatePermissions(
  template: WorkflowTemplate,
  dailyFolder: string,
): { review: boolean; folders: string[]; scopes: string[] } {
  const daily = dailyFolder.replace(/^\/+|\/+$/g, "");
  const scopes = template.mayChange.filter((entry) => entry.endsWith(":"));
  const folders = template.mayChange
    .filter((entry) => !entry.endsWith(":"))
    .map((entry) => (entry === DAILY_FOLDER ? daily : entry))
    .filter(Boolean);
  const review = template.review || !folders.length;
  return { review, folders: review ? [] : folders, scopes };
}

/** The source a new workflow from `template` starts from: its description. */
export function templateSource(template: WorkflowTemplate): string {
  return `---\ndescription: ${JSON.stringify(template.description)}\n---\n`;
}
