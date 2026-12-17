import { useState } from "react";

/**
 * What the Board is dragging: a task (`draggedId`) and the column it is over (`dropTarget`), or an
 * epic (`draggedEpicId`) and the lane it would go before (`epicDropTarget`: null for last, undefined
 * for none). `endDrag` clears the task drag.
 */
export function useBoardDrag() {
  const [draggedId, setDraggedId] = useState<string | null>(null),
    [draggedEpicId, setDraggedEpicId] = useState<string | null>(null),
    [epicDropTarget, setEpicDropTarget] = useState<string | null | undefined>(undefined),
    [dropTarget, setDropTarget] = useState<string | null>(null);
  const endDrag = () => {
    setDraggedId(null);
    setDropTarget(null);
  };
  return {
    draggedId,
    setDraggedId,
    draggedEpicId,
    setDraggedEpicId,
    epicDropTarget,
    setEpicDropTarget,
    dropTarget,
    setDropTarget,
    endDrag,
  };
}
