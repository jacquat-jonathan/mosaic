import { useEffect, useRef, type MouseEvent } from "react";
import {
  Bot,
  CalendarClock,
  Filter,
  Inbox,
  ListChecks,
  MessagesSquare,
  Plus,
  SquareKanban,
  Workflow,
} from "lucide-react";
import { useVault } from "../state/vault";
import { useUi, type Destination } from "../state/ui";
import { ChatList } from "./ChatHistory";
import { useWorkspace } from "../state/workspace";
import { useAttention } from "../state/attention";
import { useReview } from "../state/review";
import { SearchPanel } from "./SearchPanel";
import { TagsPanel } from "./TagsPanel";
import { BookmarksPanel } from "./BookmarksPanel";
import { viewPath, parseView } from "./specialTabs";
import { Button, SegmentedControl } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import { activeView, describeView, hasFilters, showBoard, useBoardViews, type BoardView } from "../state/boardViews";
import type { MenuItem } from "../state/ui";
import "./sidebarNavigation.css";
import { t, tn, tc } from "../i18n";

export { ChatList } from "./ChatHistory";

export function AreaSidebar({ destination }: { destination: Destination }) {
  const tab = useUi((s) => s.sidebarTab);
  const root = useVault((s) => s.vault?.root);
  const open = useUi.getState().openView;
  if (destination === "find")
    return (
      <>
        <DesignSystemScope as="nav" className="area-nav find-navigation" aria-label={t("Find views")}>
          {(
            [
              ["search", tc("the Search area, as a tab or heading", "Search")],
              ["bookmarks", t("Bookmarks")],
              ["tags", t("Tags")],
            ] as const
          ).map(([id, title]) => (
            <Button
              className="area-link"
              key={id}
              aria-pressed={(tab === "tags" || tab === "bookmarks" ? tab : "search") === id}
              onClick={() => useUi.getState().setSidebarTab(id)}
            >
              {title}
            </Button>
          ))}
          <Button className="area-link" onClick={() => open("search")}>
            {t("Open search in workspace")}
          </Button>
        </DesignSystemScope>
        {tab === "tags" ? (
          <TagsPanel key={root} />
        ) : tab === "bookmarks" ? (
          <BookmarksPanel key={root} />
        ) : (
          <SearchPanel key={root} />
        )}
      </>
    );
  if (destination === "board") return <BoardSidebar key={root} />;
  return <AiSidebar />;
}

/** The Board's saved views: picking one applies its search and filters to the Board. */
export function BoardSidebar() {
  const root = useVault((s) => s.vault?.root ?? "");
  useEffect(() => useBoardViews.getState().use(root), [root]);
  const views = useBoardViews((s) => s.views);
  const filters = useBoardViews((s) => s.filters);
  const onBoard = useWorkspace((s) => s.panes.find((p) => p.id === s.focused)?.active === viewPath("board"));
  const current = activeView(views, filters);
  const store = () => useBoardViews.getState();
  const rename = async (view: BoardView) => {
    const name = await useUi.getState().askText({ title: t("Rename view"), value: view.name });
    if (name?.trim() && !store().rename(view.id, name))
      useUi
        .getState()
        .showMessage({ text: t("There's already a view named “{name}”.", { name: name.trim() }), tone: "error" });
  };
  const saveCurrent = async () => {
    const name = await useUi.getState().askText({ title: t("Save view"), value: "", placeholder: t("View name") });
    if (name?.trim()) store().save(name);
  };
  const menu = (event: MouseEvent, view: BoardView, index: number) => {
    event.preventDefault();
    const items: MenuItem[] = [
      { label: t("Open"), action: () => showBoard(view.id) },
      { label: t("Rename…"), action: () => void rename(view) },
      { label: t("Move up"), disabled: index === 0, action: () => store().move(view.id, -1) },
      { label: t("Move down"), disabled: index === views.length - 1, action: () => store().move(view.id, 1) },
      { label: "", separator: true },
      {
        label: t("Update with the current filters"),
        disabled: !onBoard || !hasFilters(filters) || current?.id === view.id,
        action: () => store().save(view.name),
      },
      { label: t("Delete view"), danger: true, action: () => store().remove(view.id) },
    ];
    useUi.getState().showMenu(event.clientX, event.clientY, items);
  };
  return (
    <DesignSystemScope as="nav" className="area-nav board-nav" aria-label={t("Board views")}>
      <Button
        className="area-link"
        aria-current={onBoard && !hasFilters(filters) ? "page" : undefined}
        onClick={() => showBoard(null)}
      >
        <SquareKanban size={16} aria-hidden="true" /> <span>{t("All tasks")}</span>
      </Button>
      <h2 className="board-nav-heading">{t("Saved views")}</h2>
      {views.length ? (
        <ul className="board-view-list" aria-label={t("Saved views")}>
          {views.map((view, index) => (
            <li key={view.id}>
              <Button
                className="area-link board-view-link"
                aria-current={onBoard && current?.id === view.id ? "page" : undefined}
                title={describeView(view)}
                onClick={() => showBoard(view.id)}
                onContextMenu={(event) => menu(event, view, index)}
              >
                <Filter size={16} aria-hidden="true" />
                <span className="board-view-text">
                  <span className="board-view-name">{view.name}</span>
                  {describeView(view).toLowerCase() !== view.name.toLowerCase() && (
                    <span className="board-view-summary">{describeView(view)}</span>
                  )}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mds-hint board-nav-empty">
          {t("Search or filter the Board, then choose Save view… to keep those filters here.")}
        </p>
      )}
      {onBoard && hasFilters(filters) && !current && (
        <Button variant="secondary" className="area-link board-nav-save" onClick={() => void saveCurrent()}>
          <Plus size={16} aria-hidden="true" /> <span>{t("Save current filters…")}</span>
        </Button>
      )}
    </DesignSystemScope>
  );
}
export function AiSidebar() {
  const newChat = useRef<HTMLButtonElement>(null);
  const open = useUi.getState().openView;
  const section = useUi((s) => s.aiSection);
  const active = useWorkspace((s) => s.panes.find((p) => p.id === s.focused)?.active);
  useEffect(() => {
    if (!active?.startsWith("mosaic:")) return;
    const kind = parseView(active).kind;
    if (["chat", "chats"].includes(kind)) useUi.getState().setAiSection("chats");
    else if (
      ["agents", "workflows", "workflow", "new-workflow", "runs", "run", "activity", "connections"].includes(kind)
    )
      useUi.getState().setAiSection("automations");
  }, [active]);
  const agents = useAttention((s) => s.agents);
  const pending = useReview((s) => s.pending.length);
  const failedIds = useAttention((s) => s.unseenFailureIds);
  const unreadIds = useAttention((s) => s.unreadResultIds);
  const failed = failedIds.length;
  // Each run counts once: a new failure is named as such, other unread results as new.
  const unread = unreadIds.filter((id) => !failedIds.includes(id)).length;
  const disconnected = useAttention((s) => s.disconnected);
  const item = (kind: string, label: string, Icon: typeof Workflow, id?: string) => (
    <Button
      className="area-link"
      key={kind + (id ?? "")}
      aria-current={
        active === viewPath(kind, id) || (kind === "runs" && active?.startsWith("mosaic:run/")) ? "page" : undefined
      }
      onClick={() => open(kind, id)}
    >
      <Icon size={16} aria-hidden="true" /> <span>{label}</span>
    </Button>
  );
  return (
    <DesignSystemScope as="nav" className="area-nav ai-nav" aria-label={t("AI views")}>
      <SegmentedControl
        label={t("AI sidebar section")}
        value={section}
        options={[
          { value: "chats", label: t("Chats") },
          { value: "automations", label: t("Automations") },
        ]}
        onChange={(value) => useUi.getState().setAiSection(value)}
      />
      <div className="ai-section-content">
        {section === "chats" ? (
          <>
            <Button
              variant="secondary"
              ref={newChat}
              className="area-link ai-new-chat"
              onClick={() => useUi.getState().showChat()}
            >
              {t("+ New chat")}
            </Button>
            {item("chats", t("All chats"), MessagesSquare)}
            <ChatList fallback={newChat} inheritScope />
          </>
        ) : (
          <>
            {item("workflows", t("Workflows"), Workflow)}
            {!!agents.length && (
              <div className="ai-workflow-list" role="group" aria-label={t("Workflows")} data-user-content>
                {agents.map((a) => item("workflow", a.title, CalendarClock, a.name))}
              </div>
            )}
            <div className="ai-automation-nav">
              {item(
                "runs",
                [
                  t("All runs"),
                  // Translator: new workflow runs, after “All runs”; agrees with “runs”.
                  unread ? tn(unread, "{count} new", "{count} new") : null,
                  // Translator: new failed workflow runs, after “All runs”; agrees with “runs”.
                  failed ? tn(failed, "{count} new failed", "{count} new failed") : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
                ListChecks,
              )}
              {item("activity", pending ? `${t("Activity & review")} · ${pending}` : t("Activity & review"), Inbox)}
            </div>
          </>
        )}
      </div>
      <details className="ai-manage" open={disconnected || undefined}>
        <summary>{t("Manage")}</summary>
        {item("agents", t("Agent library"), Bot)}
      </details>
    </DesignSystemScope>
  );
}
