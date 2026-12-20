// The person's own ready-made workflows ("Save as ready-made workflow…"): notes in the agents folder's
// "Workflow templates" folder, so they sync and back up with the vault. Mosaic never runs, schedules or
// publishes them (agents::agent_file ignores that folder); they only fill the workflow form, like the
// built-in ones in gallery.ts. Shell commands are never carried over as on: a template saved from a
// workflow that ran them is stored with them off and `needs-shell: true`, and the form says so.

import { isMap, isScalar, parse, parseDocument, type YAMLMap } from "yaml";
import { msg, t } from "../i18n";
import { api } from "../ipc/api";
import type { SubjectKind } from "../ipc/types";
import { useVault } from "../state/vault";
import { uniquePath } from "../paths";
import { vaultPrefs } from "../state/vaultPreferences";
import { RUN_ON_KINDS } from "../views/workflowPresentation";
import type { WorkflowTemplate } from "./gallery";

/** As `agents::WORKFLOW_TEMPLATES_DIR`. */
export const WORKFLOW_TEMPLATES_DIR = "Workflow templates";
/** The id prefix of a "Yours" template in the picker and in the `new-workflow/<id>` tab. */
export const USER_TEMPLATE_PREFIX = "yours:";

const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export const NEEDS_SHELL = msg(
  "The workflow this was saved from ran shell commands. They are off here: turn them on below before you save, and only if you trust these instructions. Shell commands run as you, outside the vault too.",
);

/** The vault folder the person's templates live in. */
export function userTemplatesFolder(agentsFolder = vaultPrefs().agents_folder): string {
  return `${agentsFolder}/${WORKFLOW_TEMPLATES_DIR}`;
}

const truthy = (value: unknown) =>
  value === true ||
  ["true", "yes", "on"].includes(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
const list = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value == null ? [] : [value]).map((v) => String(v).trim()).filter(Boolean);

/** A template note read back into what the workflow form starts from. Its title is the file name. */
export function templateFromSource(path: string, text: string): WorkflowTemplate {
  const fm = FRONTMATTER_RE.exec(text);
  let props: Record<string, unknown> = {};
  try {
    const parsed: unknown = parse(fm?.[1] ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) props = parsed as Record<string, unknown>;
  } catch {
    // Invalid frontmatter: the instructions are still worth starting from.
  }
  const title = path
    .slice(path.lastIndexOf("/") + 1)
    .replace(/\.md$/i, "")
    .trim();
  const instructions = text.slice(fm?.[0].length ?? 0).trim();
  const mayChange = list(props["may-change"] ?? props.may_change);
  const runOn = list(props["run-on"] ?? props.run_on)
    .map((v) => v.toLowerCase())
    .filter((v): v is SubjectKind => (RUN_ON_KINDS as readonly string[]).includes(v));
  const ask = typeof props.ask === "string" ? props.ask.trim() : "";
  const description =
    typeof props.description === "string" && props.description.trim()
      ? props.description.trim()
      : (instructions.split("\n").find((line) => line.trim()) ?? title);
  return {
    id: `${USER_TEMPLATE_PREFIX}${path}`,
    path,
    title,
    description,
    instructions,
    schedule: typeof props.schedule === "string" && props.schedule.trim() ? props.schedule.trim() : undefined,
    on: list(props.on),
    runOn: [...new Set(runOn)],
    ask: ask || undefined,
    mayChange,
    // As a workflow: with no folder it may change, every change is reviewed.
    review: !mayChange.some((entry) => !entry.endsWith(":")),
    shell: false,
    needsShell: truthy(props["needs-shell"]) ? NEEDS_SHELL : undefined,
    model: typeof props.model === "string" && props.model.trim() ? props.model.trim() : undefined,
    web: truthy(props.web),
  };
}

/** A workflow's source as a template: the same definition, with shell commands off (and `needs-shell`
 * when they were on) and without `name`, which comes from the new workflow's title. */
export function templateContent(source: string, shell: boolean): string {
  const fm = FRONTMATTER_RE.exec(source);
  const body = source.slice(fm?.[0].length ?? 0).replace(/^\r?\n/, "");
  const doc = parseDocument(fm?.[1] ?? "");
  const empty = !doc.contents || (isScalar(doc.contents) && doc.contents.value === null);
  if (doc.errors.length || (!empty && !isMap(doc.contents)))
    throw new Error(t("Fix the workflow's YAML in its source before saving it as a ready-made workflow."));
  if (empty) {
    const map = doc.createNode({}) as YAMLMap.Parsed;
    map.flow = false;
    doc.contents = map;
  }
  const hadShell = shell || truthy(doc.get("shell"));
  doc.delete("shell");
  doc.delete("name");
  doc.delete("needs-shell");
  if (hadShell) doc.set("needs-shell", true);
  const yaml = isMap(doc.contents) && doc.contents.items.length ? String(doc) : "";
  return `---\n${yaml}---\n${body}`;
}

/** The template notes, directly in the templates folder, by title. */
export function userTemplatePaths(): string[] {
  const folder = `${userTemplatesFolder()}/`.toLowerCase();
  return useVault
    .getState()
    .entries.filter((entry) => {
      const path = entry.path.toLowerCase();
      return (
        !entry.is_dir && path.startsWith(folder) && !path.slice(folder.length).includes("/") && path.endsWith(".md")
      );
    })
    .map((entry) => entry.path)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export async function readUserTemplate(path: string): Promise<WorkflowTemplate> {
  return templateFromSource(path, (await api.read(path)).content ?? "");
}

/** Every template that can be read; one that can't is left out rather than hiding the others. */
export async function listUserTemplates(): Promise<WorkflowTemplate[]> {
  const read = await Promise.allSettled(userTemplatePaths().map(readUserTemplate));
  return read.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

/** Saves the workflow at `agentPath` as the template `name`; returns the template's path. */
export async function saveUserTemplate(agentPath: string, shell: boolean, name: string): Promise<string> {
  const title = name.trim();
  if (!title || /[\\/:*?"<>|]/.test(title) || title.startsWith("."))
    throw new Error(t("Enter a name without file path characters."));
  const source = (await api.read(agentPath)).content ?? "";
  const content = templateContent(source, shell);
  const path = uniquePath(
    new Set(useVault.getState().entries.map((e) => e.path.toLowerCase())),
    userTemplatesFolder(),
    title,
    "md",
  );
  const created = await api.create(path, content);
  await useVault.getState().refresh();
  return created.path;
}
