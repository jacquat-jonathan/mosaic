import { t } from "../i18n";
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Bot,
  CalendarDays,
  Files,
  FolderPlus,
  GripVertical,
  ListTodo,
  MessageSquarePlus,
  Network,
  Pencil,
  Search,
  SquareKanban,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { Button, IconButton, SettingsGroup, Switch } from "../design-system/components";
import { useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import {
  addSection,
  canMove,
  DEFAULT_RAIL,
  deleteSection,
  isDefaultRail,
  isMovable,
  isSidebarItem,
  moveBy,
  moveRelativeTo,
  moveSection,
  moveToSection,
  PINNED_ITEMS,
  RAIL_LABELS,
  sectionTitle,
  renameSection,
  sanitizeRail,
  setHidden,
  type MovableRailItem,
  type RailItem,
  type RailLayout,
  type RailSection,
} from "../rail";
import "./railSettings.css";

const ITEM_DRAG_TYPE = "application/x-mosaic-rail-settings-item";
const SECTION_DRAG_TYPE = "application/x-mosaic-rail-settings-section";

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

/** Settings › Workspace › Left bar: organize buttons into custom sections, drag and drop, show/hide. */
export function RailSettings() {
  const rawLayout = useSettings((state) => state.rail);
  const layout = sanitizeRail(rawLayout);
  const save = (next: RailLayout) => useSettings.getState().set("rail", sanitizeRail(next));
  const currentLayout = () => sanitizeRail(useSettings.getState().rail);

  const [creatingSection, setCreatingSection] = useState(false);
  const [newSectionTitle, setNewSectionTitle] = useState("");
  const [draggedItem, setDraggedItem] = useState<MovableRailItem | null>(null);
  const [dropItem, setDropItem] = useState<{ id: MovableRailItem; after: boolean } | null>(null);
  const [dropSectionId, setDropSectionId] = useState<string | null>(null);
  const [draggedSectionId, setDraggedSectionId] = useState<string | null>(null);
  const [dropSectionOrder, setDropSectionOrder] = useState<{ id: string; after: boolean } | null>(null);
  const newSectionInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (creatingSection) newSectionInput.current?.focus();
  }, [creatingSection]);

  const clearDrag = () => {
    setDraggedItem(null);
    setDropItem(null);
    setDropSectionId(null);
    setDraggedSectionId(null);
    setDropSectionOrder(null);
  };

  const createSection = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newSectionTitle.trim();
    if (!trimmed) return;
    save(addSection(currentLayout(), trimmed));
    setNewSectionTitle("");
    setCreatingSection(false);
  };

  const onRenameSection = async (section: RailSection) => {
    const title = await useUi.getState().askText({ title: t("Rename section"), value: sectionTitle(section) });
    if (!title?.trim() || title.trim() === sectionTitle(section)) return;
    save(renameSection(currentLayout(), section.id, title.trim()));
  };

  const renderRow = (id: RailItem, sectionId: string | null) => {
    const label = t(RAIL_LABELS[id]);
    const Icon = ICONS[id];
    const shown = !layout.hidden.includes(id);
    const movable = isMovable(id);
    const kind = isSidebarItem(id) ? t("Sidebar") : movable ? t("View") : t("Pinned");
    const isDragging = movable && draggedItem === id;
    const dropState = movable && dropItem?.id === id ? (dropItem.after ? "after" : "before") : undefined;

    return (
      // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
      <li
        key={id}
        className="rail-settings-row"
        data-rail-settings-item={id}
        data-hidden={shown ? undefined : "true"}
        data-dragging={isDragging || undefined}
        data-drop={dropState}
        draggable={movable}
        onDragStart={
          movable
            ? (event: DragEvent<HTMLLIElement>) => {
                event.stopPropagation();
                event.dataTransfer.setData(ITEM_DRAG_TYPE, id);
                event.dataTransfer.effectAllowed = "move";
                setDraggedItem(id);
              }
            : undefined
        }
        onDragEnd={movable ? clearDrag : undefined}
        onDragOver={
          movable
            ? (event: DragEvent<HTMLLIElement>) => {
                if (!draggedItem || draggedItem === id || !event.dataTransfer.types.includes(ITEM_DRAG_TYPE)) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = "move";
                const rect = event.currentTarget.getBoundingClientRect();
                const after = rect.height > 0 && event.clientY >= rect.top + rect.height / 2;
                if (dropSectionId !== null) setDropSectionId(null);
                if (dropItem?.id !== id || dropItem.after !== after) setDropItem({ id, after });
              }
            : undefined
        }
        onDragLeave={
          movable
            ? (event: DragEvent<HTMLLIElement>) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropItem?.id === id)
                  setDropItem(null);
              }
            : undefined
        }
        onDrop={
          movable
            ? (event: DragEvent<HTMLLIElement>) => {
                if (!draggedItem && !event.dataTransfer.types.includes(ITEM_DRAG_TYPE)) return;
                event.preventDefault();
                event.stopPropagation();
                const moved = (draggedItem || event.dataTransfer.getData(ITEM_DRAG_TYPE)) as RailItem;
                const after = dropItem?.id === id ? dropItem.after : false;
                clearDrag();
                if (!moved || moved === id || !isMovable(moved)) return;
                save(moveRelativeTo(currentLayout(), moved, id, after));
              }
            : undefined
        }
      >
        {movable ? (
          <span className="rail-settings-grip" aria-hidden="true" title={t("Drag to reorder or move between sections")}>
            <GripVertical size={15} />
          </span>
        ) : (
          <span className="rail-settings-grip-space" aria-hidden="true" />
        )}
        <Switch
          label={t("Show {label}", { label })}
          checked={shown}
          onCheckedChange={(checked) => save(setHidden(currentLayout(), id, !checked))}
        />
        <span className="rail-settings-icon" aria-hidden="true">
          <Icon size={15} />
        </span>
        <span className="rail-settings-label">{label}</span>
        <span className="rail-settings-kind">{kind}</span>
        {movable && layout.sections.length > 1 && sectionId && (
          <select
            className="rail-settings-section-select"
            aria-label={t("Move {label} to section", { label })}
            value={sectionId}
            onChange={(event) => save(moveToSection(currentLayout(), id, event.target.value))}
          >
            {layout.sections.map((section) => (
              <option key={section.id} value={section.id}>
                {sectionTitle(section)}
              </option>
            ))}
          </select>
        )}
        {movable && (
          <span className="rail-settings-move">
            <IconButton
              label={t("Move {label} up", { label })}
              disabled={!canMove(layout, id, -1)}
              onClick={() => save(moveBy(currentLayout(), id, -1))}
            >
              <ArrowUp aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t("Move {label} down", { label })}
              disabled={!canMove(layout, id, 1)}
              onClick={() => save(moveBy(currentLayout(), id, 1))}
            >
              <ArrowDown aria-hidden="true" />
            </IconButton>
          </span>
        )}
      </li>
    );
  };

  return (
    <SettingsGroup
      title={t("Left bar")}
      description={t(
        "App-wide · Drag items to reorder or move between sections, create divider groups, or right-click buttons in the bar.",
      )}
    >
      <div className="rail-settings-toolbar">
        <Button variant="secondary" onClick={() => setCreatingSection((open) => !open)}>
          <FolderPlus size={15} aria-hidden="true" /> {t("New section")}
        </Button>
      </div>

      {creatingSection && (
        <form className="rail-settings-new-section" onSubmit={createSection}>
          <input
            ref={newSectionInput}
            type="text"
            className="mds-input"
            aria-label={t("New left bar section name")}
            placeholder={t("Section name (e.g. Writing, Planning, Tools…)")}
            value={newSectionTitle}
            onChange={(event) => setNewSectionTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setCreatingSection(false);
                setNewSectionTitle("");
              }
            }}
          />
          <Button type="submit" variant="primary" disabled={!newSectionTitle.trim()}>
            {t("Create")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              setCreatingSection(false);
              setNewSectionTitle("");
            }}
          >
            {t("Cancel")}
          </Button>
        </form>
      )}

      <div className="rail-settings-sections">
        {layout.sections.map((section, sectionIndex) => {
          const isDropTarget = dropSectionId === section.id;
          const isDraggingSection = draggedSectionId === section.id;
          const sectionDropState =
            dropSectionOrder?.id === section.id ? (dropSectionOrder.after ? "after" : "before") : undefined;
          return (
            // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
            <section
              key={section.id}
              className="rail-settings-section"
              aria-label={sectionTitle(section)}
              data-rail-settings-section={section.id}
              data-drop-target={isDropTarget || undefined}
              data-section-dragging={isDraggingSection || undefined}
              data-section-drop={sectionDropState}
              onDragOver={(event: DragEvent<HTMLElement>) => {
                if (draggedItem && event.dataTransfer.types.includes(ITEM_DRAG_TYPE)) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dropItem !== null) setDropItem(null);
                  if (dropSectionId !== section.id) setDropSectionId(section.id);
                  return;
                }
                if (
                  draggedSectionId &&
                  draggedSectionId !== section.id &&
                  event.dataTransfer.types.includes(SECTION_DRAG_TYPE)
                ) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  const rect = event.currentTarget.getBoundingClientRect();
                  const after = rect.height > 0 && event.clientY >= rect.top + rect.height / 2;
                  if (dropSectionOrder?.id !== section.id || dropSectionOrder.after !== after)
                    setDropSectionOrder({ id: section.id, after });
                }
              }}
              onDragLeave={(event: DragEvent<HTMLElement>) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  if (dropSectionId === section.id) setDropSectionId(null);
                  if (dropSectionOrder?.id === section.id) setDropSectionOrder(null);
                }
              }}
              onDrop={(event: DragEvent<HTMLElement>) => {
                if (draggedItem || event.dataTransfer.types.includes(ITEM_DRAG_TYPE)) {
                  event.preventDefault();
                  const moved = (draggedItem || event.dataTransfer.getData(ITEM_DRAG_TYPE)) as RailItem;
                  clearDrag();
                  if (!moved || !isMovable(moved)) return;
                  save(moveToSection(currentLayout(), moved, section.id));
                  return;
                }
                if (draggedSectionId || event.dataTransfer.types.includes(SECTION_DRAG_TYPE)) {
                  event.preventDefault();
                  const movedId = draggedSectionId || event.dataTransfer.getData(SECTION_DRAG_TYPE);
                  const after = dropSectionOrder?.id === section.id ? dropSectionOrder.after : false;
                  clearDrag();
                  if (!movedId || movedId === section.id) return;
                  const latest = currentLayout();
                  const targetIdx = latest.sections.findIndex((item) => item.id === section.id);
                  if (targetIdx < 0) return;
                  const fromIdx = latest.sections.findIndex((item) => item.id === movedId);
                  let nextIdx = after ? targetIdx + 1 : targetIdx;
                  if (fromIdx < nextIdx) nextIdx--;
                  save(moveSection(latest, movedId, nextIdx));
                }
              }}
            >
              <header className="rail-settings-section-header">
                <div className="rail-settings-section-title">
                  {layout.sections.length > 1 && (
                    <button
                      type="button"
                      className="rail-settings-section-handle"
                      aria-label={t("Reorder section {sectionTitle}", { sectionTitle: sectionTitle(section) })}
                      title={t("Drag to reorder section (or press ↑ / ↓)")}
                      draggable
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                        event.preventDefault();
                        save(
                          moveSection(currentLayout(), section.id, sectionIndex + (event.key === "ArrowUp" ? -1 : 1)),
                        );
                      }}
                      onDragStart={(event: DragEvent<HTMLButtonElement>) => {
                        event.stopPropagation();
                        event.dataTransfer.setData(SECTION_DRAG_TYPE, section.id);
                        event.dataTransfer.effectAllowed = "move";
                        setDraggedSectionId(section.id);
                      }}
                      onDragEnd={clearDrag}
                    >
                      <GripVertical size={14} aria-hidden="true" />
                    </button>
                  )}
                  <h4>{sectionTitle(section)}</h4>
                  <span className="rail-settings-section-count">{section.items.length}</span>
                </div>
                <div className="rail-settings-section-actions">
                  <IconButton
                    label={t("Rename section {sectionTitle}", { sectionTitle: sectionTitle(section) })}
                    onClick={() => void onRenameSection(section)}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </IconButton>
                  {layout.sections.length > 1 && (
                    <IconButton
                      label={t("Delete section {sectionTitle}", { sectionTitle: sectionTitle(section) })}
                      className="rail-settings-delete"
                      title={t("Delete section (its buttons move to a neighboring section)")}
                      onClick={() => save(deleteSection(currentLayout(), section.id))}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  )}
                </div>
              </header>

              {section.items.length > 0 ? (
                <ul className="rail-settings-list" aria-label={sectionTitle(section)}>
                  {section.items.map((id) => renderRow(id, section.id))}
                </ul>
              ) : (
                <p className="rail-settings-empty" data-drop-target={isDropTarget || undefined}>
                  {t("Drop buttons here to group them in {sectionTitle}.", { sectionTitle: sectionTitle(section) })}
                </p>
              )}
            </section>
          );
        })}

        <section className="rail-settings-section" aria-label={t("Pinned to the bottom")}>
          <header className="rail-settings-section-header">
            <div className="rail-settings-section-title">
              <h4>{t("Pinned to the bottom")}</h4>
            </div>
            <span className="rail-settings-pinned-note">{t("Settings is always shown")}</span>
          </header>
          <ul className="rail-settings-list" aria-label={t("Pinned to the bottom")}>
            {PINNED_ITEMS.map((id) => renderRow(id, null))}
          </ul>
        </section>
      </div>

      <div className="rail-settings-actions">
        <Button variant="secondary" disabled={isDefaultRail(layout)} onClick={() => save(DEFAULT_RAIL)}>
          {t("Reset left bar")}
        </Button>
      </div>
    </SettingsGroup>
  );
}
