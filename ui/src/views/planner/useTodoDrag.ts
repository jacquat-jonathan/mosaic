import { useState, type DragEvent } from "react";
import type { PlannerTodo, PlannerTodoSection } from "../../ipc/types";
import type { DropMark } from "./todoModel";

export const DRAG_TYPE = "application/x-mosaic-todo";
export const SECTION_DRAG_TYPE = "application/x-mosaic-todo-section";

/**
 * The To-do view's drag state: the dragged to-do or section and where a drop would land, with the
 * handlers that only change that state. The drops themselves, which write through the api, stay in
 * the view.
 */
export function useTodoDrag() {
  const [dragged, setDragged] = useState<string | null>(null),
    [drop, setDrop] = useState<DropMark>(null),
    [dropSection, setDropSection] = useState<string | null | undefined>(undefined),
    [draggedSection, setDraggedSection] = useState<string | null>(null),
    [sectionDrop, setSectionDrop] = useState<DropMark>(null);

  const clearDrag = () => {
    setDragged(null);
    setDrop(null);
    setDropSection(undefined);
    setDraggedSection(null);
    setSectionDrop(null);
  };

  const startTodoDrag = (event: DragEvent<HTMLElement>, todo: PlannerTodo) => {
    event.stopPropagation();
    event.dataTransfer.setData(DRAG_TYPE, todo.id);
    event.dataTransfer.effectAllowed = "move";
    const rowElement = event.currentTarget.closest("li");
    if (rowElement && event.dataTransfer.setDragImage) event.dataTransfer.setDragImage(rowElement, 24, 20);
    setDragged(todo.id);
  };

  const dragOverTodo = (event: DragEvent<HTMLLIElement>, todo: PlannerTodo) => {
    if (!dragged || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const after = rect.height > 0 && event.clientY >= rect.top + rect.height / 2;
    if (dropSection !== undefined) setDropSection(undefined);
    if (drop?.id !== todo.id || drop.after !== after) setDrop({ id: todo.id, after });
  };

  const dragOverSectionTarget = (event: DragEvent<HTMLElement>, sectionId: string | null) => {
    if (dragged && event.dataTransfer.types.includes(DRAG_TYPE)) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      if (drop !== null) setDrop(null);
      if (dropSection !== sectionId) setDropSection(sectionId);
      return;
    }
    if (
      draggedSection &&
      sectionId &&
      draggedSection !== sectionId &&
      event.dataTransfer.types.includes(SECTION_DRAG_TYPE)
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const after = rect.height > 0 && event.clientY >= rect.top + rect.height / 2;
      if (sectionDrop?.id !== sectionId || sectionDrop.after !== after) setSectionDrop({ id: sectionId, after });
    }
  };

  const startSectionDrag = (event: DragEvent<HTMLElement>, section: PlannerTodoSection) => {
    event.stopPropagation();
    event.dataTransfer.setData(SECTION_DRAG_TYPE, section.id);
    event.dataTransfer.effectAllowed = "move";
    setDraggedSection(section.id);
  };

  return {
    dragged,
    drop,
    setDrop,
    dropSection,
    setDropSection,
    draggedSection,
    sectionDrop,
    setSectionDrop,
    clearDrag,
    startTodoDrag,
    dragOverTodo,
    dragOverSectionTarget,
    startSectionDrag,
  };
}
