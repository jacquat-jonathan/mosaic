import { useId, useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode, type Ref } from "react";
import { ChevronDown, ChevronRight, ArrowUp, ArrowDown, Plus, LockKeyhole } from "lucide-react";
import { Badge, Button, IconButton, MenuButton } from "./components";
import { dismissOnEscape, useDismissLayer } from "./dismiss";
import { t, tc } from "../i18n";

type ColorStyle = CSSProperties & { "--mds-planning-color"?: string };
const colorStyle = (color?: string): ColorStyle => ({ "--mds-planning-color": color ?? "var(--mds-accent)" });

/** Layout and presentation only. The consumer owns task state and drag/drop behavior. */
export function BoardGrid({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
    <div className="mds-board-grid" role="region" aria-label={label} tabIndex={0}>
      {children}
    </div>
  );
}

export function BoardColumn({
  title,
  count,
  dropTarget,
  children,
  label,
  headingLevel = 4,
  actions,
  countBadge,
  ...dropEvents
}: {
  title: string;
  count: number;
  dropTarget?: boolean;
  children: ReactNode;
  label?: string;
  headingLevel?: 3 | 4;
  /** Controls shown in the column header after the count. */
  actions?: ReactNode;
  /** Shown in place of the count badge, such as a count against a limit. */
  countBadge?: ReactNode;
} & Pick<HTMLAttributes<HTMLElement>, "onDragOver" | "onDragLeave" | "onDrop">) {
  const id = useId();
  const Heading = headingLevel === 3 ? "h3" : "h4";
  return (
    <section
      {...dropEvents}
      className="mds-board-column"
      aria-label={label}
      aria-labelledby={label ? undefined : id}
      data-drop-target={dropTarget || undefined}
    >
      <header>
        <Heading id={id}>{title}</Heading>
        {countBadge ?? <Badge aria-label={t("{count} tasks", { count })}>{count}</Badge>}
        {actions}
      </header>
      <div className="mds-board-column-body">{children}</div>
    </section>
  );
}

export function BoardDropIndicator({
  label = t("Drop task here"),
  active = false,
}: {
  label?: string;
  active?: boolean;
}) {
  return (
    <div className="mds-board-drop" data-active={active || undefined}>
      {label}
    </div>
  );
}

/** The complete epic is the drag surface; embedded controls keep their normal interactions. */
export function EpicLane({
  title,
  draggable = false,
  dragging,
  dropPosition,
  children,
  onDragStart,
  ...dragEvents
}: {
  title: string;
  draggable?: boolean;
  dragging?: boolean;
  dropPosition?: "before" | "after";
  children: ReactNode;
} & Pick<HTMLAttributes<HTMLElement>, "onDragStart" | "onDragEnd" | "onDragOver" | "onDrop">) {
  const fromControl = useRef(false);
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    <section
      {...dragEvents}
      className="mds-epic-lane"
      aria-label={t("{title} epic", { title })}
      draggable={draggable}
      data-dragging={dragging || undefined}
      data-drop-position={dropPosition}
      onPointerDownCapture={(event) => {
        fromControl.current = !!(event.target as HTMLElement).closest(
          "button,input,select,textarea,a,[contenteditable=true]",
        );
      }}
      onDragStart={(event) => {
        if ((event.target as HTMLElement).closest('[draggable="true"]') !== event.currentTarget) return;
        if (fromControl.current) {
          event.preventDefault();
          return;
        }
        onDragStart?.(event);
      }}
    >
      {children}
    </section>
  );
}

export function EpicHeader({
  title,
  count,
  color,
  expanded,
  onExpandedChange,
  onMoveUp,
  onMoveDown,
  onCreateTask,
  actions,
  headingLevel = 3,
  reorderDisabled = false,
}: {
  title: string;
  count: number;
  color?: string;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onCreateTask?: () => void;
  actions?: ReactNode;
  headingLevel?: 2 | 3;
  reorderDisabled?: boolean;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <header className="mds-epic-header" style={colorStyle(color)}>
      <IconButton
        label={expanded ? t("Collapse {title}", { title }) : t("Expand {title}", { title })}
        aria-expanded={expanded}
        onClick={() => onExpandedChange(!expanded)}
      >
        {expanded ? <ChevronDown /> : <ChevronRight />}
      </IconButton>
      <Heading>{title}</Heading>
      <span className="mds-hint">{t("{count} tasks", { count })}</span>
      <span className="mds-epic-actions">
        {onCreateTask && (
          <Button
            aria-label={t("Add task to {title}", { title })}
            onClick={(event) => {
              event.currentTarget.focus();
              onCreateTask();
            }}
          >
            <Plus aria-hidden="true" />
            {t("Task")}
          </Button>
        )}
        {(onMoveUp || onMoveDown) && (
          <>
            <IconButton
              label={t("Move {title} up", { title })}
              disabled={reorderDisabled || !onMoveUp}
              onClick={onMoveUp}
            >
              <ArrowUp />
            </IconButton>
            <IconButton
              label={t("Move {title} down", { title })}
              disabled={reorderDisabled || !onMoveDown}
              onClick={onMoveDown}
            >
              <ArrowDown />
            </IconButton>
          </>
        )}
        {actions}
      </span>
    </header>
  );
}

export function BoardCard({
  title,
  description,
  metadata,
  selected,
  disabled,
  onOpen,
  children,
  actions,
  draggable = false,
  dragging,
  id,
  ref,
  titleTabIndex,
  onDragStart,
  onDragEnd,
  onKeyDown,
  className,
  ...cardProps
}: {
  title: string;
  description?: string;
  metadata?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  onOpen(): void;
  children?: ReactNode;
  actions?: ReactNode;
  draggable?: boolean;
  dragging?: boolean;
  id?: string;
  ref?: Ref<HTMLElement>;
  /** -1 when the card itself is the stop for Tab (a column with one stop and arrow keys between cards). */
  titleTabIndex?: number;
} & Omit<HTMLAttributes<HTMLElement>, "title">) {
  const fromControl = useRef(false);
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    <article
      {...cardProps}
      id={id}
      ref={ref}
      className={["mds-board-card", className].filter(Boolean).join(" ")}
      aria-label={title}
      data-selected={selected || undefined}
      draggable={draggable && !disabled}
      data-dragging={dragging || undefined}
      onKeyDown={onKeyDown}
      onPointerDownCapture={(event) => {
        fromControl.current = !!(event.target as HTMLElement).closest(
          "button:not(.mds-board-card-title),input,select,textarea,a,[contenteditable=true]",
        );
      }}
      onDragStart={(event) => {
        event.stopPropagation();
        if (disabled || fromControl.current) {
          event.preventDefault();
          return;
        }
        onDragStart?.(event);
      }}
      onDragEnd={(event) => {
        event.stopPropagation();
        onDragEnd?.(event);
      }}
    >
      <Button
        className="mds-board-card-title"
        aria-pressed={!!selected}
        disabled={disabled}
        tabIndex={titleTabIndex}
        onClick={onOpen}
      >
        {title}
      </Button>
      {description && <p>{description}</p>}
      {metadata && <div className="mds-planning-meta">{metadata}</div>}
      {children}
      {actions && <footer>{actions}</footer>}
    </article>
  );
}

export function PlannerExportMenu({
  label = t("Export plan"),
  onExport,
}: {
  label?: string;
  onExport(format: "json" | "csv"): void;
}) {
  return (
    <MenuButton
      label={label}
      items={[
        { id: "json", label: t("JSON export"), onSelect: () => onExport("json") },
        { id: "csv", label: t("CSV table"), onSelect: () => onExport("csv") },
      ]}
    />
  );
}

export type CalendarLayer = {
  id: string;
  label: string;
  visible: boolean;
  color?: string;
  readOnly?: boolean;
  disabled?: boolean;
};

/** A disclosure containing form controls: normal Tab order, Escape and outside dismissal. */
export function CalendarChooser({
  label = t("Calendars"),
  layers,
  onVisibilityChange,
  actions,
}: {
  label?: string;
  layers: readonly CalendarLayer[];
  onVisibilityChange(id: string, visible: boolean): void;
  actions?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  // The anchor holds the trigger and the checkboxes: toggling a layer keeps the chooser open.
  useDismissLayer({
    open,
    inside: () => [anchor.current],
    onDismiss: (reason) => {
      setOpen(false);
      if (reason === "escape") trigger.current?.focus();
    },
  });
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    <div
      ref={anchor}
      className="mds-calendar-chooser"
      onBlur={(event) => {
        // WebKit may report null while a pointer moves focus to a checkbox.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={open ? dismissOnEscape : undefined}
    >
      <Button
        ref={trigger}
        variant="secondary"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => {
          // Safari pointer activation does not focus buttons by default.
          event.currentTarget.focus();
          setOpen(!open);
        }}
      >
        {label}
        <ChevronDown aria-hidden="true" />
      </Button>
      {open && (
        <div id={id} className="mds-calendar-layers" role="group" aria-label={label}>
          {layers.map((layer) => (
            <label key={layer.id} style={colorStyle(layer.color)}>
              <input
                type="checkbox"
                checked={layer.visible}
                disabled={layer.disabled}
                onClick={(event) => event.currentTarget.focus()}
                onChange={(event) => onVisibilityChange(layer.id, event.target.checked)}
              />
              <span className="mds-planning-dot" aria-hidden="true" />
              <span>{layer.label}</span>
              {layer.readOnly && (
                <>
                  <LockKeyhole size={14} aria-hidden="true" />
                  <span className="mds-planning-sr-only">{t("Read only")}</span>
                </>
              )}
            </label>
          ))}
          {actions && <footer>{actions}</footer>}
        </div>
      )}
    </div>
  );
}

export function CalendarChip({
  title,
  time,
  kind = "event",
  color,
  selected,
  readOnly,
  disabled,
  onOpen,
}: {
  title: string;
  time?: string;
  kind?: "event" | "session" | "due";
  color?: string;
  selected?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  onOpen(): void;
}) {
  return (
    <button
      type="button"
      className={`mds-calendar-chip mds-calendar-chip--${kind}`}
      style={colorStyle(color)}
      data-selected={selected || undefined}
      aria-pressed={!!selected}
      disabled={disabled}
      onClick={onOpen}
    >
      {time && <span className="mds-calendar-chip-time">{time}</span>}
      <strong>{title}</strong>
      <span className="mds-calendar-chip-kind">
        {kind === "session" ? t("Work session") : kind === "due" ? t("Due date") : t("Event")}
        {readOnly && (
          <>
            {" "}
            · <LockKeyhole size={12} aria-hidden="true" /> {t("Read only")}
          </>
        )}
      </span>
    </button>
  );
}

export function CalendarGrid({
  label,
  columns = 7,
  children,
}: {
  label: string;
  columns?: 1 | 5 | 7;
  children: ReactNode;
}) {
  return (
    <div
      className="mds-calendar-grid"
      role="region"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
      tabIndex={0}
      style={{ "--mds-calendar-columns": columns } as CSSProperties}
    >
      {children}
    </div>
  );
}

export function CalendarDay({
  label,
  date,
  today,
  selected,
  onOpen,
  children,
}: {
  label: string;
  date: string;
  today?: boolean;
  selected?: boolean;
  onOpen(): void;
  children?: ReactNode;
}) {
  return (
    <section className="mds-calendar-day" aria-label={label} data-today={today || undefined}>
      <Button
        className="mds-calendar-day-heading"
        aria-label={t("Open {label}", { label })}
        aria-pressed={!!selected}
        aria-current={today ? "date" : undefined}
        onClick={onOpen}
      >
        {date}
      </Button>
      <div className="mds-calendar-day-items">{children}</div>
    </section>
  );
}

export function CalendarSessionMenu({
  label = t("Session actions"),
  onEdit,
  onUnschedule,
  disabled = false,
}: {
  label?: string;
  onEdit(): void;
  onUnschedule(): void;
  disabled?: boolean;
}) {
  return (
    <MenuButton
      label={label}
      items={[
        { id: "edit", label: t("Edit work session"), disabled, onSelect: onEdit },
        { id: "unschedule", label: t("Unschedule session"), danger: true, disabled, onSelect: onUnschedule },
      ]}
    />
  );
}

export function TaskTray({
  title: named,
  count,
  collapsed,
  onCollapsedChange,
  filters,
  children,
}: {
  title?: string;
  count: number;
  collapsed: boolean;
  onCollapsedChange(collapsed: boolean): void;
  filters?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const title = named ?? tc("heading of the tasks not done yet", "Open tasks");
  // The default title's own words; a given title is lower-cased into the sentence.
  const toggle =
    named === undefined
      ? collapsed
        ? t("Show open tasks")
        : t("Hide open tasks")
      : collapsed
        ? t("Show {title}", { title: named.toLowerCase() })
        : t("Hide {title}", { title: named.toLowerCase() });
  return (
    <aside className="mds-task-tray" aria-label={title}>
      <header>
        <IconButton
          label={toggle}
          aria-expanded={!collapsed}
          aria-controls={!collapsed ? id : undefined}
          onClick={() => onCollapsedChange(!collapsed)}
        >
          {collapsed ? <ChevronRight /> : <ChevronDown />}
        </IconButton>
        <h3>{title}</h3>
        <Badge>{count}</Badge>
      </header>
      {!collapsed && (
        <div id={id} className="mds-task-tray-body">
          {filters}
          {children}
        </div>
      )}
    </aside>
  );
}

export function TaskTrayGroup({
  title,
  count,
  color,
  children,
}: {
  title: string;
  count: number;
  color?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="mds-task-tray-group" style={colorStyle(color)} aria-labelledby={id}>
      <h4 id={id}>
        <span className="mds-planning-dot" aria-hidden="true" />
        {title}
        <Badge>{count}</Badge>
      </h4>
      <div>{children}</div>
    </section>
  );
}

export function TaskTrayItem({
  title,
  metadata,
  disabled,
  onSchedule,
}: {
  title: string;
  metadata?: string;
  disabled?: boolean;
  onSchedule(): void;
}) {
  return (
    <Button
      className="mds-task-tray-item"
      aria-label={t("Schedule {title}", { title })}
      disabled={disabled}
      onClick={onSchedule}
    >
      <strong>{title}</strong>
      {metadata && <span className="mds-planning-meta">{metadata}</span>}
    </Button>
  );
}
