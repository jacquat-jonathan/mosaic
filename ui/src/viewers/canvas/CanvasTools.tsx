// The canvas's toolbar, shown in the document toolbar: undo and redo, adding cards, shapes, stickers,
// files and groups, layout, the AI notes, fit to view and More.

import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bot,
  Ellipsis,
  FileText,
  KanbanSquare,
  Maximize,
  Network,
  Plus,
  Redo2,
  Shapes,
  Smile,
  SquareDashed,
  Undo2,
} from "lucide-react";
import { useUi, type MenuItem } from "../../state/ui";
import { Button, IconButton } from "../../design-system/components";
import { ShapePalette, type PaletteItem, type PaletteKind } from "./ShapePalette";

export function CanvasTools({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onCard,
  onPalette,
  onGroup,
  onFile,
  onFit,
  onLayout,
  arrange,
  onTask,
  onMore,
  aiNotes,
  onAiNotes,
  host,
}: {
  onCard(): void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo(): void;
  onRedo(): void;
  onPalette(item: PaletteItem): void;
  onGroup(): void;
  onFile(): void;
  onFit(): void;
  onLayout(direction: "TB" | "LR"): void;
  /** Align and Distribute for the selected cards. */
  arrange(): MenuItem[];
  onTask(): void;
  onMore(button: HTMLElement): void;
  /** How many cards hold a note for the AI: a button lists them when there are any. */
  aiNotes: number;
  onAiNotes(button: HTMLElement): void;
  host: HTMLElement;
}) {
  const shapeButton = useRef<HTMLButtonElement>(null);
  const stickerButton = useRef<HTMLButtonElement>(null);
  const [palette, setPalette] = useState<{ anchor: DOMRect; kind: PaletteKind } | null>(null);
  const toggle = (kind: PaletteKind, button: HTMLElement) =>
    setPalette(palette?.kind === kind ? null : { anchor: button.getBoundingClientRect(), kind });
  return createPortal(
    <span className="canvas-tools">
      <IconButton label="Undo" title="Undo (⌘Z)" disabled={!canUndo} onClick={onUndo}>
        <Undo2 size={14} />
      </IconButton>
      <IconButton label="Redo" title="Redo (⇧⌘Z)" disabled={!canRedo} onClick={onRedo}>
        <Redo2 size={14} />
      </IconButton>
      <Button aria-label="Card" onClick={onCard} title="Add a text card (or double-click the canvas)">
        <Plus size={14} />
        <span className="canvas-tool-label">Card</span>
      </Button>
      <Button aria-label="Task" onClick={onTask} title="Add a Board task as a card that follows the task">
        <KanbanSquare size={14} />
        <span className="canvas-tool-label">Task</span>
      </Button>
      <Button
        ref={shapeButton}
        aria-label="Shape"
        title="Add a shape: click one, or drag it onto the canvas"
        aria-expanded={palette?.kind === "shapes"}
        onClick={(e) => toggle("shapes", e.currentTarget)}
      >
        <Shapes size={14} />
        <span className="canvas-tool-label">Shape</span>
      </Button>
      <Button
        ref={stickerButton}
        aria-label="Sticker"
        title="Add a sticker: click one, or drag it onto the canvas"
        aria-expanded={palette?.kind === "stickers"}
        onClick={(e) => toggle("stickers", e.currentTarget)}
      >
        <Smile size={14} />
        <span className="canvas-tool-label">Sticker</span>
      </Button>
      {palette && (
        <ShapePalette
          anchor={palette.anchor}
          kind={palette.kind}
          returnFocusRef={palette.kind === "shapes" ? shapeButton : stickerButton}
          onClose={() => setPalette(null)}
          onPick={(item) => {
            setPalette(null);
            onPalette(item);
          }}
        />
      )}
      <Button aria-label="File" onClick={onFile} title="Add a note or file (or drag one from the sidebar)">
        <FileText size={14} />
        <span className="canvas-tool-label">File</span>
      </Button>
      <Button aria-label="Group" title="Add a group (a frame to put cards in)" onClick={onGroup}>
        <SquareDashed size={14} />
        <span className="canvas-tool-label">Group</span>
      </Button>
      <Button
        aria-label="Layout"
        title="Arrange the selected cards (or all) along their connections, or align and distribute them"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          useUi
            .getState()
            .showMenu(
              r.left,
              r.bottom + 4,
              [
                { label: "Top to bottom", action: () => onLayout("TB") },
                { label: "Left to right", action: () => onLayout("LR") },
                { label: "", separator: true },
                ...arrange(),
              ],
              e.currentTarget,
            );
        }}
      >
        <Network size={14} />
        <span className="canvas-tool-label">Layout</span>
      </Button>
      {aiNotes > 0 && (
        <Button
          aria-label={`Notes for the AI: ${aiNotes}`}
          title="Notes left for the AI on this canvas: go to one, or ask the AI to apply them"
          onClick={(e) => onAiNotes(e.currentTarget)}
        >
          <Bot size={14} />
          <span className="canvas-tool-label">AI notes · {aiNotes}</span>
        </Button>
      )}
      <IconButton label="Fit to view" onClick={onFit}>
        <Maximize size={14} />
      </IconButton>
      <IconButton label="More" onClick={(e) => onMore(e.currentTarget)} title="More: copy as Mermaid, export, present">
        <Ellipsis size={14} />
      </IconButton>
    </span>,
    host,
  );
}
