// The palette under the canvas toolbar's Shape and Sticker buttons: click a shape, icon or sticker to
// place it in the middle of the view, or drag it to where it should go.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { X } from "lucide-react";
import { Button, IconButton } from "../../design-system/components";
import { dismissOnEscape, useDismissLayer } from "../../design-system/dismiss";
import { DesignSystemScope } from "../../views/DesignSystemScope";
import { createPortal } from "react-dom";
import { SHAPES, SHAPE_GROUPS, ShapePreview, type ShapeName } from "../../diagrams/shapes";
import { ICONS, ICON_NAMES, iconLabel } from "../../diagrams/icons";
import { STICKERS } from "../../diagrams/stickers";
import { t } from "../../i18n";

/** Drag data for a shape or icon from the palette onto the canvas. */
export const SHAPE_DRAG = "application/x-mosaic-shape";
export type PaletteItem = { shape: ShapeName } | { icon: string } | { sticker: string };
/** Which palette: shapes and icons (Shape button), or emoji stickers (Sticker button). */
export type PaletteKind = "shapes" | "stickers";

export function ShapePalette({
  anchor,
  kind = "shapes",
  onPick,
  onClose,
  returnFocusRef,
}: {
  anchor: DOMRect;
  kind?: PaletteKind;
  onPick(item: PaletteItem): void;
  onClose(): void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const restore = useRef(true);
  const [position, setPosition] = useState({ left: 8, top: 8, width: 460, maxHeight: 500 });
  useLayoutEffect(() => {
    const place = () => {
      const scale = Number.parseFloat(document.documentElement.style.zoom) || 1;
      const width = Math.min(460, (window.innerWidth - 16) / scale);
      const top = Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - 240));
      const left = Math.max(8, Math.min(anchor.left - 200, window.innerWidth - width * scale - 8));
      setPosition({ left: left / scale, top: top / scale, width, maxHeight: (window.innerHeight - top - 8) / scale });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  // The Shape button counts as inside: it toggles the palette closed itself.
  useDismissLayer({
    open: true,
    inside: () => [ref.current, returnFocusRef.current],
    onDismiss: (reason) => {
      // A press elsewhere leaves focus where it landed; Escape returns it to the Shape button.
      if (reason === "outside") restore.current = false;
      close.current();
    },
  });
  useEffect(() => {
    restore.current = true;
    ref.current?.querySelector<HTMLButtonElement>(".palette-tile")?.focus({ preventScroll: true });
    return () => {
      if (restore.current) returnFocusRef.current?.focus();
    };
  }, [returnFocusRef]);
  const tile = (item: PaletteItem, label: string, picture: React.ReactNode) => (
    <Button
      key={JSON.stringify(item)}
      className="palette-tile"
      title={t("{label}: click to add, or drag onto the canvas", { label })}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(SHAPE_DRAG, JSON.stringify(item));
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={() => onPick(item)}
    >
      {picture}
      <span>{label.replace(/ \(.*\)$/, "")}</span>
    </Button>
  );
  const title = kind === "stickers" ? t("Stickers") : t("Shapes and icons");
  return createPortal(
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    <div ref={ref} style={{ position: "fixed", zIndex: 70, ...position }} onKeyDown={dismissOnEscape}>
      <DesignSystemScope className="canvas-palette" role="dialog" aria-label={title}>
        <header>
          <h3>{title}</h3>
          <IconButton label={kind === "stickers" ? t("Close stickers") : t("Close shapes")} onClick={onClose}>
            <X />
          </IconButton>
        </header>
        {kind === "stickers" ? (
          <section>
            <div className="palette-grid stickers">
              {STICKERS.map((s) =>
                tile(
                  { sticker: s.emoji },
                  t(s.name),
                  <span className="palette-emoji" aria-hidden="true">
                    {s.emoji}
                  </span>,
                ),
              )}
            </div>
            <p className="palette-hint">{t("A sticker is a card: double-click it to type any other emoji.")}</p>
          </section>
        ) : (
          <>
            {SHAPE_GROUPS.map((g) => (
              <section key={g}>
                <h4>{g}</h4>
                <div className="palette-grid">
                  {SHAPES.filter((s) => s.group === g).map((s) =>
                    tile({ shape: s.name }, s.label, <ShapePreview shape={s.name} />),
                  )}
                </div>
              </section>
            ))}
            <section>
              <h4>{t("Icons")}</h4>
              <div className="palette-grid">
                {ICON_NAMES.map((name) => {
                  const Icon = ICONS[name];
                  return tile({ icon: name }, iconLabel(name), <Icon size={18} strokeWidth={1.6} />);
                })}
              </div>
            </section>
          </>
        )}
      </DesignSystemScope>
    </div>,
    document.body,
  );
}
