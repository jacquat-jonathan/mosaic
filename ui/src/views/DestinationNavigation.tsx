import { useEffect, useId, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import {
  Bell,
  Bot,
  CalendarDays,
  Files,
  ListTodo,
  MessageSquarePlus,
  Network,
  Search,
  Settings,
  SquareKanban,
} from "lucide-react";
import { Badge, IconButton } from "../design-system/components";
import { useUi, type Destination, type MenuItem } from "../state/ui";
import { useWorkspace } from "../state/workspace";
import { showBoard } from "../state/boardViews";
import { useSettings } from "../state/settings";
import { graphTab, parseView } from "./specialTabs";
import { useUpdateFlow } from "../state/updates";
import { useReview } from "../state/review";
import { useAttention } from "../state/attention";
import { useNotifications } from "../state/notifications";
import { useFeedback } from "../feedback/store";
import { shortcutOf } from "../commands";
import { openCalendar } from "../actions";
import {
  canMove,
  groupOf,
  moveBy,
  moveTo,
  RAIL_LABELS,
  setHidden,
  type RailItem,
  type RailLayout,
  type SidebarItem,
  type ViewItem,
} from "../rail";
import { DesignSystemScope } from "./DesignSystemScope";
import "./destinationNavigation.css";

const ICONS: Record<RailItem, typeof Files> = {
  notes: Files,
  find: Search,
  ai: Bot,
  board: SquareKanban,
  todo: ListTodo,
  calendar: CalendarDays,
  graph: Network,
  notifications: Bell,
  feedback: MessageSquarePlus,
};
/** The command whose shortcut a view's tooltip shows. */
const VIEW_COMMANDS: Record<ViewItem, string> = {
  board: "open-board",
  todo: "open-todo",
  calendar: "calendar",
  graph: "graph",
  notifications: "open-notifications",
};
const DRAG_TYPE = "application/x-mosaic-rail";

const saveRail = (layout: RailLayout) => useSettings.getState().set("rail", layout);

export function openRailView(id: ViewItem) {
  if (id === "calendar") openCalendar();
  else if (id === "graph") void useWorkspace.getState().open(graphTab(), { newTab: true });
  else if (id === "board") showBoard();
  else useUi.getState().openView(id);
}

/** Right-click menu of a left-bar item: move it within its group, hide it, or customize the whole bar. */
export function railMenu(layout: RailLayout, id?: RailItem): MenuItem[] {
  const customize: MenuItem = {
    label: "Customize left bar…",
    action: () => useUi.getState().openSettings("workspace"),
  };
  const hidden = layout.hidden.map((other) => ({
    label: `Show ${RAIL_LABELS[other]}`,
    action: () => saveRail(setHidden(useSettings.getState().rail, other, false)),
  }));
  const own: MenuItem[] = id
    ? [
        ...(groupOf(id)
          ? [
              {
                label: "Move up",
                disabled: !canMove(layout, id, -1),
                action: () => saveRail(moveBy(useSettings.getState().rail, id, -1)),
              },
              {
                label: "Move down",
                disabled: !canMove(layout, id, 1),
                action: () => saveRail(moveBy(useSettings.getState().rail, id, 1)),
              },
            ]
          : []),
        {
          label: `Hide ${RAIL_LABELS[id]}`,
          action: () => saveRail(setHidden(useSettings.getState().rail, id, true)),
        },
        { label: "", separator: true },
      ]
    : [];
  return [...own, ...(hidden.length ? [...hidden, { label: "", separator: true }] : []), customize];
}

export function DestinationNavigation() {
  const updateReady = useUpdateFlow((s) => s.phase === "built");
  const updateAvailable = useUpdateFlow((s) => !!s.check?.update_available);
  const selected = useUi((state) => state.destination);
  const sidebar = useUi((state) => state.leftSidebar);
  const layout = useSettings((state) => state.rail);
  const active = useWorkspace((state) => state.panes.find((pane) => pane.id === state.focused)?.active);
  const pending = useReview((state) => state.pending.length);
  const failed = useAttention((state) => state.unseenFailureIds.length);
  const count = pending + failed;
  const unread = useNotifications(
    (state) => state.all.filter((n) => !state.dismissed.has(n.id) && !state.read.has(n.id)).length,
  );
  const attentionDescription = [
    pending ? `${pending} pending ${pending === 1 ? "review" : "reviews"}` : "",
    failed ? `${failed} new failed ${failed === 1 ? "run" : "runs"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const description = `${useId()}-attention`;
  const buttons = useRef(new Map<Destination, HTMLButtonElement>());
  const [focusTarget, setFocusTarget] = useState<Destination | null>(null);
  const [dragging, setDragging] = useState<RailItem | null>(null);
  const [dropAt, setDropAt] = useState<{ id: RailItem; after: boolean } | null>(null);
  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget !== selected) {
      setFocusTarget(null);
      return;
    }
    // A newly mounted area may focus its own first field. Arrow navigation stays in the tab list.
    const timer = setTimeout(() => {
      buttons.current.get(focusTarget)?.focus({ preventScroll: true });
      setFocusTarget(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [focusTarget, selected]);

  const shown = <T extends RailItem>(list: T[]) => list.filter((id) => !layout.hidden.includes(id));
  const destinations = shown(layout.sidebar);
  const views = shown(layout.views);

  const menu = (event: MouseEvent, id?: RailItem) => {
    event.preventDefault();
    event.stopPropagation();
    useUi.getState().showMenu(event.clientX, event.clientY, railMenu(useSettings.getState().rail, id));
  };
  /** Drag-and-drop reordering within a group. */
  const drag = (id: RailItem) => ({
    draggable: true,
    "data-drop": dropAt?.id === id && dragging && dragging !== id ? (dropAt.after ? "after" : "before") : undefined,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.setData(DRAG_TYPE, id);
      event.dataTransfer.effectAllowed = "move";
      setDragging(id);
    },
    onDragEnd: () => {
      setDragging(null);
      setDropAt(null);
    },
    onDragOver: (event: DragEvent) => {
      if (!dragging || groupOf(dragging) !== groupOf(id)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const after = event.clientY > box.top + box.height / 2;
      if (dropAt?.id !== id || dropAt.after !== after) setDropAt({ id, after });
    },
    onDrop: (event: DragEvent) => {
      const moved = event.dataTransfer.getData(DRAG_TYPE) as RailItem;
      event.preventDefault();
      setDragging(null);
      setDropAt(null);
      const group = groupOf(id);
      if (!moved || moved === id || !group || groupOf(moved) !== group) return;
      const current = useSettings.getState().rail;
      const list = (group === "sidebar" ? current.sidebar : current.views).filter((other) => other !== moved);
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const after = event.clientY > box.top + box.height / 2;
      saveRail(moveTo(current, moved, list.indexOf(id as never) + (after ? 1 : 0)));
    },
    onContextMenu: (event: MouseEvent) => menu(event, id),
  });

  const viewButton = (id: ViewItem, index: number): ReactNode => {
    const Icon = ICONS[id];
    const keys = shortcutOf(VIEW_COMMANDS[id]);
    const kind = active?.startsWith("mosaic:") ? parseView(active).kind : null;
    const pressed =
      id === "calendar"
        ? !!kind && ["calendar", "week", "today"].includes(kind)
        : id === "graph"
          ? active === graphTab()
          : active === `mosaic:${id}`;
    const label = id === "notifications" && unread ? `Notifications (${unread} unread)` : RAIL_LABELS[id];
    return (
      <IconButton
        key={id}
        label={label}
        className="destination-view"
        data-rail-item={id}
        data-section-start={index === 0 ? "true" : undefined}
        aria-pressed={pressed}
        title={keys ? `${RAIL_LABELS[id]} (${keys})` : RAIL_LABELS[id]}
        onClick={() => openRailView(id)}
        {...drag(id)}
      >
        <Icon aria-hidden="true" />
        {id === "notifications" && unread > 0 && (
          <Badge className="destination-attention" aria-hidden="true">
            {unread > 99 ? "99+" : unread}
          </Badge>
        )}
      </IconButton>
    );
  };

  return (
    <DesignSystemScope
      as="nav"
      className="icon-bar destination-navigation"
      aria-label="Destinations"
      data-focus-region
      data-dragging={dragging ?? undefined}
      tabIndex={-1}
      onContextMenu={(event: MouseEvent) => menu(event)}
    >
      {destinations.length > 0 && (
        <div role="tablist" aria-label="Destinations" aria-orientation="vertical" className="destination-group">
          {destinations.map((id: SidebarItem, index) => {
            const Icon = ICONS[id];
            const label = RAIL_LABELS[id];
            return (
              <IconButton
                key={id}
                label={label}
                ref={(node) => {
                  if (node) buttons.current.set(id, node);
                  else buttons.current.delete(id);
                }}
                role="tab"
                data-rail-item={id}
                aria-selected={selected === id}
                tabIndex={selected === id || (!destinations.includes(selected as SidebarItem) && index === 0) ? 0 : -1}
                aria-describedby={id === "ai" && count > 0 ? description : undefined}
                title={sidebar && selected === id ? `${label} — click to hide the sidebar` : label}
                onClick={() => useUi.getState().selectDestination(id)}
                onKeyDown={(event) => {
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const at =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? destinations.length - 1
                        : (index + (event.key === "ArrowDown" ? 1 : -1) + destinations.length) % destinations.length;
                  useUi.setState({ destination: destinations[at], leftSidebar: true });
                  setFocusTarget(destinations[at]);
                }}
                {...drag(id)}
              >
                <Icon aria-hidden="true" />
                {id === "ai" && count > 0 && (
                  <>
                    <Badge className="destination-attention" title={attentionDescription} aria-hidden="true">
                      {count > 99 ? "99+" : count}
                    </Badge>
                    <span id={description} className="destination-description">
                      {attentionDescription}
                    </span>
                  </>
                )}
              </IconButton>
            );
          })}
        </div>
      )}
      {/* Views open in the workspace rather than a sidebar. */}
      {views.map(viewButton)}
      <IconButton
        label="Settings"
        data-section-start="true"
        aria-pressed={active === "mosaic:settings"}
        title={`${updateReady ? "Update ready to install · " : updateAvailable ? "Update available · " : ""}Settings (${shortcutOf("settings")})`}
        aria-describedby={updateReady || updateAvailable ? `${description}-update` : undefined}
        onClick={() => useUi.getState().openSettings()}
        onContextMenu={(event: MouseEvent) => menu(event)}
      >
        <Settings aria-hidden="true" />
        {(updateReady || updateAvailable) && (
          <Badge
            aria-hidden="true"
            className="destination-attention"
            title={updateReady ? "Update ready to install" : "Update available"}
          >
            •
          </Badge>
        )}
      </IconButton>
      {(updateReady || updateAvailable) && (
        <span className="destination-description" id={`${description}-update`}>
          {updateReady ? "Update ready to install" : "Update available"}
        </span>
      )}
      {/* Pinned to the bottom of the rail, apart from the destinations, and shown with the sidebar hidden too.
          The spacer only grows: in a short window the button still keeps its divider clear of Settings. */}
      <div className="destination-spacer" aria-hidden="true" />
      {!layout.hidden.includes("feedback") && (
        <IconButton
          label="Send feedback"
          className="destination-feedback"
          data-section-start="true"
          aria-haspopup="dialog"
          onClick={(event) => useFeedback.getState().show(event.currentTarget)}
          onContextMenu={(event: MouseEvent) => menu(event, "feedback")}
        >
          <MessageSquarePlus aria-hidden="true" />
        </IconButton>
      )}
    </DesignSystemScope>
  );
}
