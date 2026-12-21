import { msg, t, type MessageKey, msgc } from "../i18n";

// Reserved workspace routes; file paths never contain this prefix.
export const CALENDAR_TAB = "mosaic:calendar";
/** The graph of the whole vault, or of the notes around `note`. */
export const graphTab = (note?: string) => viewPath("graph", note);
export const isSpecialTab = (path: string) => path.startsWith("mosaic:");
export const viewPath = (kind: string, id?: string) => `mosaic:${kind}${id ? `/${encodeURIComponent(id)}` : ""}`;
export function parseView(path: string): { kind: string; id: string } {
  const [kind, ...rest] = path.slice(7).split("/");
  try {
    return { kind, id: decodeURIComponent(rest.join("/")) };
  } catch {
    return { kind, id: "" };
  }
}
const names: Record<string, MessageKey> = {
  calendar: msg("Calendar"),
  today: msg("Today"),
  tasks: msg("Tasks"),
  board: msg("Task board"),
  todo: msg("To-do list"),
  week: msg("My week"),
  overdue: msg("Overdue"),
  projects: msg("Project tasks"),
  search: msgc("the Search area, as a tab or heading", "Search"),
  query: msg("Query"),
  chat: msg("Chat"),
  chats: msg("Chats"),
  agents: msg("Agents"),
  workflows: msg("Workflows"),
  workflow: msg("Workflow"),
  "new-workflow": msg("Create workflow"),
  run: msgc("a workflow run, as a tab name", "Run"),
  runs: msg("Runs"),
  activity: msg("Activity & review"),
  notifications: msg("Notifications"),
  connections: msg("Connections"),
  settings: msg("Settings"),
  planning: msg("Planning view"),
  graph: msg("Graph"),
};
export const specialTabName = (path: string) => {
  const { kind, id } = parseView(path);
  if (kind === "graph" && id) return t("Graph · {note}", { note: id.split("/").pop()!.replace(/\.md$/, "") });
  const name = names[kind] ? t(names[kind]) : kind;
  return `${name}${id && ["workflow", "run", "planning"].includes(kind) ? ` · ${id}` : ""}`;
};
export function contextKind(path: string | null): "note" | "chat" | "workflow" | "calendar" | null {
  if (!path) return null;
  if (!isSpecialTab(path)) return "note";
  const { kind } = parseView(path);
  if (["calendar", "today", "week"].includes(kind)) return "calendar";
  return kind === "chat" || kind === "workflow" ? kind : null;
}
