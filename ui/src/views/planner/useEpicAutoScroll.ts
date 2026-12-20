import { useEffect, useRef, type RefObject } from "react";
import { treeAutoScrollStep } from "../treeAutoScroll";

/**
 * Scrolls the Board's lanes while an epic or a card is dragged near their top or bottom edge. The Board calls
 * `updateEpicAutoScroll` as the drag moves and `stopEpicAutoScroll` when it leaves, drops or ends.
 */
export function useEpicAutoScroll(boardScrollRef: RefObject<HTMLDivElement | null>) {
  const epicScrollFrame = useRef<number | null>(null),
    epicScrollStep = useRef(0);
  const stopEpicAutoScroll = () => {
    epicScrollStep.current = 0;
    if (epicScrollFrame.current !== null) cancelAnimationFrame(epicScrollFrame.current);
    epicScrollFrame.current = null;
  };
  const epicAutoScrollFrame = () => {
    epicScrollFrame.current = null;
    const board = boardScrollRef.current,
      step = epicScrollStep.current;
    if (!board || step === 0) return;
    const before = board.scrollTop;
    board.scrollTop += step;
    if (board.scrollTop === before) return;
    epicScrollFrame.current = requestAnimationFrame(epicAutoScrollFrame);
  };
  const updateEpicAutoScroll = (clientY: number) => {
    const board = boardScrollRef.current;
    if (!board) return;
    const bounds = board.getBoundingClientRect();
    epicScrollStep.current = treeAutoScrollStep(clientY, bounds.top, bounds.bottom);
    if (epicScrollStep.current === 0) return stopEpicAutoScroll();
    if (epicScrollFrame.current === null) epicScrollFrame.current = requestAnimationFrame(epicAutoScrollFrame);
  };
  useEffect(
    () => () => {
      epicScrollStep.current = 0;
      if (epicScrollFrame.current !== null) cancelAnimationFrame(epicScrollFrame.current);
      epicScrollFrame.current = null;
    },
    [],
  );
  return { updateEpicAutoScroll, stopEpicAutoScroll };
}
