import { t, tn } from "../i18n";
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
  isMovable,
  isSidebarItem,
  moveBy,
  moveRelativeTo,
  moveToSection,
  RAIL_LABELS,
  sectionTitle,
  sanitizeRail,
  sectionOf,
  setHidden,
  type MovableRailItem,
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

const saveRail = (layout: RailLayout) => useSettings.getState().set("rail", sanitizeRail(layout));

export function openRailView(id: ViewItem) {
  if (id === "calendar") openCalendar();
  else if (id === "graph") void useWorkspace.getState().open(graphTab(), { newTab: true });
  else if (id === "board") showBoard();
  else useUi.getState().openView(id);
}

/** Right-click menu of a left-bar item: move it (including across sections), hide it, or customize the bar. */
export function railMenu(rawLayout: RailLayout, id?: RailItem): MenuItem[] {
  const layout = sanitizeRail(rawLayout);
  const customize: MenuItem = {
    label: t("Customize left bar…"),
    action: () => useUi.getState().openSettings("workspace"),
  };
  const hidden = layout.hidden.map((other) => ({
    label: t("Show {name}", { name: t(RAIL_LABELS[other]) }),
    action: () => saveRail(setHidden(sanitizeRail(useSettings.getState().rail), other, false)),
  }));
  const currentSection = id ? sectionOf(layout, id) : null;
  const otherSections =
    id && isMovable(id) ? layout.sections.filter((section) => section.id !== currentSection?.id) : [];
  const own: MenuItem[] = id
    ? [
        ...(isMovable(id)
          ? [
              {
                label: t("Move up"),
                disabled: !canMove(layout, id, -1),
                action: () => saveRail(moveBy(sanitizeRail(useSettings.getState().rail), id, -1)),
              },
              {
                label: t("Move down"),
                disabled: !canMove(layout, id, 1),
                action: () => saveRail(moveBy(sanitizeRail(useSettings.getState().rail), id, 1)),
              },
              ...otherSections.map((section) => ({
                label: t("Move to {section}", { section: sectionTitle(section) }),
                action: () => saveRail(moveToSection(sanitizeRail(useSettings.getState().rail), id, section.id)),
              })),
            ]
          : []),
        {
          label: t("Hide {name}", { name: t(RAIL_LABELS[id]) }),
          action: () => saveRail(setHidden(sanitizeRail(useSettings.getState().rail), id, true)),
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
  const rawLayout = useSettings((state) => state.rail);
  const layout = sanitizeRail(rawLayout);
  const active = useWorkspace((state) => state.panes.find((pane) => pane.id === state.focused)?.active);
  const pending = useReview((state) => state.pending.length);
  const failed = useAttention((state) => state.unseenFailureIds.length);
  const count = pending + failed;
  const unread = useNotifications(
    (state) => state.all.filter((n) => !state.dismissed.has(n.id) && !state.read.has(n.id)).length,
  );
  const attentionDescription = [
    pending ? tn(pending, "{count} pending review", "{count} pending reviews") : "",
    failed ? tn(failed, "{count} new failed run", "{count} new failed runs") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const description = `${useId()}-attention`;
  const buttons = useRef(new Map<Destination, HTMLButtonElement>());
  const [focusTarget, setFocusTarget] = useState<Destination | null>(null);
  const [dragging, setDragging] = useState<MovableRailItem | null>(null);
  const [dropAt, setDropAt] = useState<{ id: MovableRailItem; after: boolean } | null>(null);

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

  const visibleSections = layout.sections
    .map((section) => ({
      ...section,
      items: section.items.filter((id) => !layout.hidden.includes(id)),
    }))
    .filter((section) => section.items.length > 0);

  const visibleSidebarTabs: SidebarItem[] = visibleSections
    .flatMap((section) => section.items)
    .filter((id): id is SidebarItem => isSidebarItem(id));

  const menu = (event: MouseEvent, id?: RailItem) => {
    event.preventDefault();
    event.stopPropagation();
    useUi.getState().showMenu(event.clientX, event.clientY, railMenu(useSettings.getState().rail, id));
  };

  /** Drag-and-drop reordering within and across sections. */
  const drag = (id: MovableRailItem) => ({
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
      if (!dragging || dragging === id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const after = event.clientY > box.top + box.height / 2;
      if (dropAt?.id !== id || dropAt.after !== after) setDropAt({ id, after });
    },
    onDrop: (event: DragEvent) => {
      const moved = (event.dataTransfer.getData(DRAG_TYPE) || dragging) as RailItem;
      event.preventDefault();
      setDragging(null);
      setDropAt(null);
      if (!moved || moved === id || !isMovable(moved)) return;
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const after = event.clientY > box.top + box.height / 2;
      saveRail(moveRelativeTo(sanitizeRail(useSettings.getState().rail), moved, id, after));
    },
    onContextMenu: (event: MouseEvent) => menu(event, id),
  });

  const renderItem = (id: MovableRailItem, sectionStart: boolean): ReactNode => {
    const Icon = ICONS[id];
    const label = t(RAIL_LABELS[id]);
    if (isSidebarItem(id)) {
      const tabIndexAt = visibleSidebarTabs.indexOf(id);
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
          data-section-start={sectionStart ? "true" : undefined}
          aria-selected={selected === id}
          tabIndex={
            selected === id || (!visibleSidebarTabs.includes(selected as SidebarItem) && tabIndexAt === 0) ? 0 : -1
          }
          aria-describedby={id === "ai" && count > 0 ? description : undefined}
          title={sidebar && selected === id ? t("{label} — click to hide the sidebar", { label }) : label}
          onClick={() => useUi.getState().selectDestination(id)}
          onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const total = visibleSidebarTabs.length;
            if (!total) return;
            const at =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? total - 1
                  : (tabIndexAt + (event.key === "ArrowDown" ? 1 : -1) + total) % total;
            useUi.setState({ destination: visibleSidebarTabs[at], leftSidebar: true });
            setFocusTarget(visibleSidebarTabs[at]);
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
    }

    const keys = shortcutOf(VIEW_COMMANDS[id]);
    const kind = active?.startsWith("mosaic:") ? parseView(active).kind : null;
    const pressed =
      id === "calendar"
        ? !!kind && ["calendar", "week", "today"].includes(kind)
        : id === "graph"
          ? active === graphTab()
          : active === `mosaic:${id}`;
    const ariaLabel = id === "notifications" && unread ? `Notifications (${unread} unread)` : label;
    return (
      <IconButton
        key={id}
        label={ariaLabel}
        className="destination-view"
        data-rail-item={id}
        data-section-start={sectionStart ? "true" : undefined}
        aria-pressed={pressed}
        title={keys ? `${label} (${keys})` : label}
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
      aria-label={t("Destinations")}
      data-focus-region
      data-dragging={dragging ?? undefined}
      tabIndex={-1}
      onContextMenu={(event: MouseEvent) => menu(event)}
    >
      {visibleSections.map((section, sectionIndex) => {
        const hasTabs = section.items.some((id) => isSidebarItem(id));
        return (
          <div
            key={section.id}
            // A tab list's name and orientation come with its role, never without it.
            {...(hasTabs
              ? { role: "tablist", "aria-label": sectionTitle(section), "aria-orientation": "vertical" as const }
              : {})}
            className="destination-group"
            data-rail-section={section.id}
          >
            {section.items.map((id, itemIndex) => renderItem(id, sectionIndex > 0 && itemIndex === 0))}
          </div>
        );
      })}
      <IconButton
        label={t("Settings")}
        data-section-start="true"
        aria-pressed={active === "mosaic:settings"}
        title={
          updateReady
            ? t("Update ready to install · Settings ({shortcut})", { shortcut: shortcutOf("settings") })
            : updateAvailable
              ? t("Update available · Settings ({shortcut})", { shortcut: shortcutOf("settings") })
              : t("Settings ({shortcut})", { shortcut: shortcutOf("settings") })
        }
        aria-describedby={updateReady || updateAvailable ? `${description}-update` : undefined}
        onClick={() => useUi.getState().openSettings()}
        onContextMenu={(event: MouseEvent) => menu(event)}
      >
        <Settings aria-hidden="true" />
        {(updateReady || updateAvailable) && (
          <Badge
            aria-hidden="true"
            className="destination-attention"
            title={updateReady ? t("Update ready to install") : t("Update available")}
          >
            •
          </Badge>
        )}
      </IconButton>
      {(updateReady || updateAvailable) && (
        <span className="destination-description" id={`${description}-update`}>
          {updateReady ? t("Update ready to install") : t("Update available")}
        </span>
      )}
      {/* Pinned to the bottom of the rail, apart from the destinations, and shown with the sidebar hidden too.
          The spacer only grows: in a short window the button still keeps its divider clear of Settings. */}
      <div className="destination-spacer" aria-hidden="true" />
      {!layout.hidden.includes("feedback") && (
        <IconButton
          label={t("Send feedback")}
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
