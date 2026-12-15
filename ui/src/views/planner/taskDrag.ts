import type { TaskDragPreview } from "./UnscheduledTray";

/** What a Board card puts on the drag: its task id. The calendar accepts it like an Open tasks entry. */
export const BOARD_TASK_DRAG = "application/x-mosaic-planner-task";

/** The Board card being dragged, for the calendar's ghost: drag data can't be read until the drop. */
let boardDrag: TaskDragPreview | null = null;

export function setBoardTaskDrag(preview: TaskDragPreview | null) {
  boardDrag = preview;
}

/** The Board card being dragged over the calendar, if this drag is one. */
export function boardTaskDrag(types: readonly string[] | undefined): TaskDragPreview | null {
  return types?.includes(BOARD_TASK_DRAG) ? boardDrag : null;
}

/** Whether a drag carries a task: an Open tasks entry or a Board card. */
export function isTaskDrag(types: readonly string[] | undefined, trayType: string): boolean {
  return !!types && (types.includes(BOARD_TASK_DRAG) || types.includes(trayType));
}
