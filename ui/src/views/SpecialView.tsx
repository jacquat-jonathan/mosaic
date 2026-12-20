import { Notice } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import { useVault } from "../state/vault";
import { parseView } from "./specialTabs";
import { ChatHistoryPage } from "./ChatHistory";
import { Workflows, WorkflowForm, RunDetail } from "./Workflows";
import { galleryWorkflow, type WorkflowTemplate } from "../workflows/gallery";
import { readUserTemplate, USER_TEMPLATE_PREFIX } from "../workflows/userTemplates";
import { errorMessage } from "../ipc/types";
import { lazy, Suspense, useEffect, useState } from "react";
import { useUi } from "../state/ui";
import { useWorkspace } from "../state/workspace";
import { SearchPanel } from "./SearchPanel";
import { ViewLoading } from "./ViewLoading";
import { t } from "../i18n";

// Views most launches never open are fetched on first use. Search, chat history and workflows stay
// in the main bundle: the sidebars, which are always there, use them too.
const CalendarView = lazy(() => import("./CalendarView").then((m) => ({ default: m.CalendarView })));
const ChatPanel = lazy(() => import("./ChatPanel").then((m) => ({ default: m.ChatPanel })));
const ActivityPanel = lazy(() => import("./ActivityPanel").then((m) => ({ default: m.ActivityPanel })));
const Settings = lazy(() => import("./Settings").then((m) => ({ default: m.Settings })));
const TaskBoard = lazy(() => import("./TaskBoard").then((m) => ({ default: m.TaskBoard })));
const TodoView = lazy(() => import("./planner/TodoView").then((m) => ({ default: m.TodoView })));
const TaskQueryView = lazy(() => import("./TaskQueryView").then((m) => ({ default: m.TaskQueryView })));
const NotificationsView = lazy(() => import("./NotificationsView").then((m) => ({ default: m.NotificationsView })));
const GraphView = lazy(() => import("./GraphView").then((m) => ({ default: m.GraphView })));

export function SpecialView({ path }: { path: string }) {
  return (
    <Suspense fallback={<ViewLoading />}>
      <View path={path} />
    </Suspense>
  );
}

function View({ path }: { path: string }) {
  const { kind, id } = parseView(path);
  const root = useVault((s) => s.vault?.root);
  switch (kind) {
    case "calendar":
      return <CalendarView key={`${root}/${kind}`} />;
    case "week":
      return <CalendarView key={`${root}/${kind}`} initialMode="week" />;
    case "today":
      return <CalendarView key={`${root}/${kind}`} initialMode="day" />;
    case "chat":
      return <ChatPanel id={id} />;
    case "chats":
      return <ChatHistoryPage />;
    case "agents":
      return <Workflows agentsOnly />;
    case "workflows":
      return <Workflows />;
    case "workflow":
      return <Workflows name={id} />;
    case "new-workflow":
      return id.startsWith(USER_TEMPLATE_PREFIX) ? (
        <UserTemplateForm key={id} path={id.slice(USER_TEMPLATE_PREFIX.length)} />
      ) : (
        <WorkflowForm key={id} template={id ? galleryWorkflow(id) : undefined} />
      );
    case "runs":
      return <Workflows runsOnly />;
    case "run":
      return <RunDetail id={id} />;
    case "activity":
      return <ActivityPanel />;
    case "notifications":
      return <NotificationsView />;
    case "connections":
      return <LegacyConnections />;
    case "settings":
      return <Settings />;
    case "search":
      return <SearchPanel />;
    case "graph":
      return <GraphView key={`${root}/${id}`} note={id || null} />;
    case "todo":
      return <TodoView key={root} />;
    case "board":
      return <TaskBoard key={root} />;
    case "tasks":
    case "overdue":
    case "projects":
    case "planning":
    case "query":
      return <TaskQueryView key={`${root}/${kind}/${id}`} kind={kind} id={id} />;
    default:
      return (
        <DesignSystemScope className="empty workspace-empty">
          <Notice>{t("This workspace view is no longer available.")}</Notice>
        </DesignSystemScope>
      );
  }
}

function LegacyConnections() {
  useEffect(() => {
    const workspace = useWorkspace.getState();
    const pane = workspace.panes.find((item) => item.active === "mosaic:connections");
    if (pane) useWorkspace.setState({ focused: pane.id });
    useUi.getState().openSettings("ai");
    if (pane) workspace.closeTab(pane.id, "mosaic:connections");
  }, []);
  return null;
}

/** A workflow form started from one of the person's own templates, read from its note first. */
function UserTemplateForm({ path }: { path: string }) {
  const [template, setTemplate] = useState<WorkflowTemplate | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    readUserTemplate(path).then(
      (t) => live && setTemplate(t),
      (e) => live && setProblem(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [path]);
  if (template) return <WorkflowForm template={template} />;
  return (
    <DesignSystemScope className="empty workspace-empty">
      <Notice tone={problem ? "error" : undefined}>
        {problem
          ? t("The ready-made workflow {path} couldn't be read: {problem}", { path, problem })
          : t("Loading the ready-made workflow…")}
      </Notice>
    </DesignSystemScope>
  );
}
