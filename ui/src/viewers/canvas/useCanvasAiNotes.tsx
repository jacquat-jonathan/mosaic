import { useMemo } from "react";
import { Bot } from "lucide-react";
import { useUi, type MenuItem } from "../../state/ui";
import { isNoteWindow } from "../../noteWindow";
import { useChat } from "../../state/chat";
import { aiNoteOf, type CanvasDoc, type CanvasNode } from "./jsonCanvas";
import { readingOrder } from "./cardTasks";
import type { CanvasState } from "./canvasState";
import type { FindHit } from "./canvasFind";
import { t } from "../../i18n";

/**
 * Notes for the AI on cards: how many there are, editing one, the toolbar's menu of them (each
 * shown on the canvas), and a new chat that asks the AI to apply them.
 */
export function useCanvasAiNotes(
  s: CanvasState,
  path: string,
  {
    showDoc,
    showHit,
    setCardsField,
  }: {
    showDoc: (doc: CanvasDoc, select?: ReadonlySet<string>) => void;
    showHit: (hit: FindHit | undefined) => void;
    setCardsField: (ids: Iterable<string>, key: string, value: unknown, fallback?: unknown) => void;
  },
) {
  const aiNoteCount = useMemo(() => s.nodes.filter((n) => aiNoteOf(n.data.node) !== undefined).length, [s.nodes]);
  /** Asks for the card's note for the AI (blank removes it), as one step. */
  const editAiNote = async (id: string, current: string | undefined) => {
    const text = await useUi.getState().askText({
      title: t("Note for the AI"),
      value: current ?? "",
      placeholder: t("What should the AI change here? E.g. split this service in two"),
    });
    if (text === null || !s.open.current) return;
    setCardsField([id], "aiNote", text.trim() || undefined);
  };
  /** The cards with a note for the AI, in reading order. */
  const aiNoteCards = () => readingOrder(s.docRef.current.nodes.filter((n) => aiNoteOf(n) !== undefined));
  /** Selects a card and brings it to the middle of the view. */
  const showCard = (id: string) => {
    showDoc(s.docRef.current, new Set([id]));
    requestAnimationFrame(() => showHit({ kind: "node", id }));
  };
  /** Opens a new chat about this canvas, with a message (not sent) asking to apply its notes. */
  const askAiToApplyNotes = () => {
    s.commitRef.current();
    const ui = useUi.getState();
    const id = useChat.getState().create([path]);
    useChat.getState().update(id, {
      draft: t(
        "Apply the notes for the AI on this canvas: each card's `aiNote` says what to change. Remove each note from its card once you've acted on it, and tell me about any you couldn't apply.",
      ),
    });
    useUi.setState({ destination: "ai", leftSidebar: true, aiSection: "chats" });
    ui.openView("chat", id);
  };
  const aiNotesMenu = (): MenuItem[] => {
    const cards = aiNoteCards();
    const name = (n: CanvasNode) =>
      (n.type === "text" ? n.text : n.type === "group" ? n.label : n.type === "file" ? n.file : n.url)
        ?.replace(/[#*_`>[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 48) || t("Untitled card");
    return [
      ...cards.map((n) => ({ label: name(n), detail: aiNoteOf(n), action: () => showCard(n.id) })),
      { label: "", separator: true },
      // Chats are the main window's: a canvas in a window of its own doesn't start one (see
      // editor/aiNotes.ts).
      ...(isNoteWindow()
        ? []
        : [{ label: t("Ask AI to apply them…"), icon: <Bot size={14} />, action: askAiToApplyNotes }]),
      {
        label: t("Remove all notes for AI"),
        danger: true,
        action: () =>
          setCardsField(
            cards.map((n) => n.id),
            "aiNote",
            undefined,
          ),
      },
    ];
  };
  return { aiNoteCount, editAiNote, aiNotesMenu };
}
