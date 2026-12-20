// The canvas's cards as React Flow draws them: text, file and link cards, shapes and groups.

import { memo, type CSSProperties } from "react";
import { NodeResizer, type NodeProps } from "@xyflow/react";
import {
  LABELLESS,
  ShapeOutline,
  borderOf,
  cssShape,
  isShape,
  paperFill,
  type ShapeName,
} from "../../../diagrams/shapes";
import { iconOf } from "../../../diagrams/icons";
import { iconTopOf, type CardData, type FlowNode } from "../canvasModel";
import {
  KNOWN_NODE_TYPES,
  colorOf,
  isLocked,
  pageOf,
  textAlignOf,
  textSizeOf,
  tintOf,
  verticalAlignOf,
  type CanvasNode,
} from "../jsonCanvas";
import { TaskCard } from "../TaskCard";
import { AiNoteBadge, CardIcon, LockBadge } from "./badges";
import { FileCard, LinkCard } from "./FileCard";
import { Handles } from "./Handles";
import { TextCard, TimingCard } from "./TextCard";
import { t } from "../../../i18n";

/** Where the free space goes around the text, by vertical alignment: [above, below]. */
const VALIGN_MARGINS = { top: ["0", "auto"], middle: ["auto", "auto"], bottom: ["auto", "0"] } as const;

/** The card's text size and alignment as CSS variables (read by `.canvas-text`; see styles.css). */
function textVars(n: CanvasNode): CSSProperties {
  const align = textAlignOf(n);
  const valign = verticalAlignOf(n);
  return {
    ...(textSizeOf(n) !== 14 ? { ["--card-text-size" as string]: `${textSizeOf(n)}px` } : {}),
    ...(align ? { ["--card-text-align" as string]: align } : {}),
    ...(valign
      ? {
          ["--card-valign-before" as string]: VALIGN_MARGINS[valign][0],
          ["--card-valign-after" as string]: VALIGN_MARGINS[valign][1],
        }
      : {}),
  };
}

export const Card = memo(function Card({ data, selected, width, height }: NodeProps<FlowNode>) {
  const n = data.node;
  const color = colorOf(n.color);
  const locked = isLocked(n);
  if (n.type === "text" && typeof n.task === "string" && n.task)
    return (
      <TaskCard
        node={n}
        selected={selected}
        color={color}
        locked={locked}
        handles={<Handles node={n} extra={data.extraHandles} />}
      />
    );
  if (n.type === "text" && isShape(n.shape))
    return (
      <ShapeCard
        data={data}
        selected={selected}
        shape={n.shape}
        color={color}
        // The live size: a card being resized is laid out at its new size, not the one it was loaded with.
        width={width ?? n.width}
        height={height ?? n.height}
      />
    );
  // The resize and connection points sit outside the card's box, which clips its content (see
  // TaskCard too): inside it, their outer half would be cut off and couldn't be grabbed.
  return (
    <>
      <div
        className={`canvas-card ${selected ? "selected" : ""}`}
        style={{ ...(color ? { borderColor: color, ["--card-tint" as string]: color } : {}), ...textVars(n) }}
      >
        {locked && <LockBadge />}
        <AiNoteBadge node={n} />
        {n.type === "text" && iconOf(n.icon) && <CardIcon name={n.icon!} color={color} />}
        {n.type === "text" && (
          <TextCard
            id={n.id}
            text={n.text ?? ""}
            onText={data.onText}
            canvasPath={data.canvasPath}
            startEditing={data.fresh}
            locked={locked}
          />
        )}
        {n.type === "file" && (
          <FileCard id={n.id} file={n.file ?? ""} subpath={n.subpath} page={pageOf(n)} selected={selected} />
        )}
        {n.type === "link" && <LinkCard url={n.url ?? ""} />}
        {!KNOWN_NODE_TYPES.includes(n.type) && (
          <div
            className="canvas-unknown"
            title={t("Mosaic can't show this card yet. It is kept as is when the canvas is saved.")}
          >
            {t("Unsupported card type “{type}”", { type: n.type })}
          </div>
        )}
      </div>
      <NodeResizer
        isVisible={selected && !locked}
        minWidth={120}
        minHeight={60}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      <Handles node={n} extra={data.extraHandles} />
    </>
  );
});

/** A text card drawn as a diagram shape: the outline behind, the Markdown text centred on top. */
function ShapeCard({
  data,
  selected,
  shape,
  color,
  width,
  height,
}: {
  data: CardData;
  selected: boolean;
  shape: ShapeName;
  color: string | undefined;
  width: number;
  height: number;
}) {
  const n = data.node;
  const style = {
    stroke: color ?? "var(--shape-stroke)",
    fill: paperFill(shape, color) ?? (color ? `color-mix(in srgb, ${color} 14%, var(--bg))` : "var(--bg)"),
    border: borderOf(shape, n.border),
  };
  const css = cssShape(shape, style);
  const locked = isLocked(n);
  return (
    <div
      className={`canvas-shape shape-${shape} ${selected ? "selected" : ""} ${css ? "css-shape" : ""}`}
      style={{ ...(css ?? {}), ...(shape === "sticker" ? {} : textVars(n)) }}
    >
      {locked && <LockBadge />}
      <AiNoteBadge node={n} />
      {!css && <ShapeOutline shape={shape} style={style} />}
      {iconOf(n.icon) && <CardIcon name={n.icon!} color={color} top={iconTopOf(shape, height)} />}
      {shape === "sticker" ? (
        <div
          className="shape-text"
          // The sticker's text scales with the card, like the Rust renderer's (70 % of its smaller side).
          style={{ fontSize: Math.round(Math.min(width, height) * 0.7), color }}
        >
          <TextCard
            id={n.id}
            text={n.text ?? ""}
            onText={data.onText}
            canvasPath={data.canvasPath}
            startEditing={data.fresh}
            locked={locked}
          />
        </div>
      ) : shape === "timing" ? (
        <TimingCard
          id={n.id}
          text={n.text ?? ""}
          width={width}
          height={height}
          stroke={color}
          onText={data.onText}
          locked={locked}
        />
      ) : (
        !LABELLESS.has(shape) && (
          <div className="shape-text">
            <TextCard
              id={n.id}
              text={n.text ?? ""}
              onText={data.onText}
              canvasPath={data.canvasPath}
              compartments={shape === "class"}
              lineBreaks
              startEditing={data.fresh}
              locked={locked}
            />
          </div>
        )
      )}
      {/* After the outline and text, so neither paints over the inner half of a handle. */}
      <NodeResizer
        isVisible={selected && !locked}
        minWidth={60}
        minHeight={40}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      <Handles node={n} extra={data.extraHandles} />
    </div>
  );
}

export const GroupCard = memo(function GroupCard({ data, selected }: NodeProps<FlowNode>) {
  const n = data.node;
  const color = colorOf(n.color);
  return (
    <div
      className={`canvas-group ${selected ? "selected" : ""}`}
      style={color ? { borderColor: color, background: tintOf(n.color, "14") } : undefined}
    >
      {isLocked(n) && <LockBadge />}
      <AiNoteBadge node={n} />
      {n.label && (
        <div className="canvas-group-label" data-user-content style={color ? { color } : undefined}>
          {n.label}
        </div>
      )}
      <NodeResizer
        isVisible={selected && !isLocked(n)}
        minWidth={160}
        minHeight={100}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      <Handles node={n} extra={data.extraHandles} />
    </div>
  );
});
