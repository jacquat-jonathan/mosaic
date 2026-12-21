// The small marks on a card: its note for the AI, its lock, and its icon.

import { Bot, Lock } from "lucide-react";
import { iconOf } from "../../../diagrams/icons";
import { aiNoteOf, type CanvasNode } from "../jsonCanvas";
import { t } from "../../../i18n";

/** A card with a note for the AI: a small robot in its corner, the note in its tooltip. */
export function AiNoteBadge({ node }: { node: CanvasNode }) {
  const note = aiNoteOf(node);
  if (!note) return null;
  return (
    <span className="canvas-ai-note" title={t("Note for the AI: {note}", { note })}>
      <Bot size={12} aria-label={t("Note for the AI")} />
    </span>
  );
}

export function LockBadge() {
  return (
    <span className="canvas-lock" title={t("Locked: unlock it from its menu to move, resize, edit or delete it")}>
      <Lock size={12} aria-label={t("Locked")} />
    </span>
  );
}

export function CardIcon({ name, color, top = 10 }: { name: string; color: string | undefined; top?: number }) {
  const Icon = iconOf(name)!;
  return (
    <div className="card-icon" aria-hidden style={top !== 10 ? { paddingTop: top } : undefined}>
      <Icon size={34} strokeWidth={1.75} color={color ?? "currentColor"} />
    </div>
  );
}
