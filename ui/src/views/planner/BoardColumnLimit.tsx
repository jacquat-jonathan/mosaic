import { CircleAlert } from "lucide-react";
import { limitState } from "./boardLimits";
import "./boardColumnLimit.css";
import { t, tc } from "../../i18n";

/**
 * A limited Board column's count, in its header in every lane: the column's cards on the whole
 * Board against its limit (`6 / 5`). A full column says "Full"; one over its limit says "Over limit"
 * with an icon and the error colours, so the state never rests on colour alone. Kept apart from the
 * card list, and fed numbers only.
 */
export function BoardColumnLimit({ count, limit }: { count: number; limit: number }) {
  const state = limitState(count, limit);
  return (
    <span
      className="board-column-limit"
      data-state={state}
      title={t("{count} on the Board, limit {limit}", { count, limit })}
    >
      {state === "over" && <CircleAlert size={12} aria-hidden="true" />}
      <span className="board-column-limit-count">
        {count} / {limit}
      </span>
      {state !== "under" && (
        <span>{state === "over" ? t("Over limit") : tc("a Board column at its limit", "Full")}</span>
      )}
    </span>
  );
}
