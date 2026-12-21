import { flushSync } from "react-dom";
import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { NodeChangeset, EdgeChangeset, type Edge } from "@xyflow/react";
import { KanbanSquare, Lock, Pipette, Bot } from "lucide-react";
import { useWorkspace } from "../../state/workspace";
import { rememberColor, useSettings } from "../../state/settings";
import { useUi, type MenuItem } from "../../state/ui";
import { openExternal } from "../../ipc/api";
import { kindOf } from "../../ipc/kinds";
import {
  COLOR_SWATCHES,
  colorOf,
  rgbOf,
  isLocked,
  pageOf,
  textAlignOf,
  verticalAlignOf,
  aiNoteOf,
  textSizeOf,
  TEXT_SIZES,
  type CanvasEdge,
  type CanvasNode,
} from "./jsonCanvas";
import { BORDERS, ENDS, LABELLESS, LINES, SHAPES, SHAPE_GROUPS, isShape } from "../../diagrams/shapes";
import { openBoardTask } from "../../state/boardTask";
import { edgeEnds, type DiagramEdgeData } from "./DiagramEdge";
import { flowsOf, parseFlows } from "./flowHighlight";
import { cardTaskFields } from "./cardTasks";
import { reorderNodes } from "./arrange";
import { ICONS, ICON_NAMES, iconLabel } from "../../diagrams/icons";
import {
  defaultVerticalAlign,
  growsToFit,
  taskPair,
  toFlowEdge,
  withField,
  type FlowNode,
  type TaskPair,
} from "./canvasModel";
import type { CanvasState, EditDoc } from "./canvasState";
import { t, tn, tc } from "../../i18n";

// The card and connection context menus. They build their items from an explicit set of actions
// (CanvasMenuActions) that CanvasFlow puts together from its own functions and its hooks'.

/** What the menus act with: shared state, and the canvas's own and its hooks' functions. */
export type CanvasMenuActions = Pick<CanvasState, "nodesRef" | "edgesRef" | "commitRef" | "setNodes" | "setEdges"> & {
  editDoc: EditDoc;
  setCardsField: (ids: Iterable<string>, key: string, value: unknown, fallback?: unknown) => void;
  setNodeField: (id: string, patch: Partial<CanvasNode>) => void;
  askPage: (id: string, file: string, current: number) => Promise<void>;
  fitToText: (ids: string[]) => void;
  arrangeItems: (cards: CanvasNode[], refId?: string) => MenuItem[];
  makeBoardTasks: (ids: string[]) => Promise<void>;
  editAiNote: (id: string, current: string | undefined) => Promise<void>;
  duplicate: (ids: ReadonlySet<string>) => void;
  dependencyItem: (pair: TaskPair) => MenuItem;
  onNodesChange: (changes: NodeChangeset<FlowNode>) => void;
  onEdgesChange: (changes: EdgeChangeset<Edge>) => void;
  pickColor: (current: string | undefined, apply: (c: string) => void) => void;
};

/** A small round swatch of a colour, shown before its name in the Colour menu. */
const swatch = (color: string) => <span className="canvas-color-swatch" style={{ background: color }} />;

/**
 * The hidden colour input behind "Custom colour…": `pickColor` opens the system picker on it, and
 * each colour chosen is applied (see the input's onInput in CanvasFlow and the effect below).
 */
export function useColorPicker() {
  const colorInput = useRef<HTMLInputElement>(null);
  const applyColor = useRef<((c: string) => void) | null>(null);
  const colorTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(colorTimer.current), []);
  // The colour the picker settles on (the native "change" event; React's onChange fires for every
  // colour on the way): applied at once and kept in the recent colours.
  useEffect(() => {
    const input = colorInput.current;
    if (!input) return;
    const settled = () => {
      window.clearTimeout(colorTimer.current);
      const value = input.value;
      rememberColor(value);
      flushSync(() => applyColor.current?.(value));
    };
    input.addEventListener("change", settled);
    return () => input.removeEventListener("change", settled);
  }, []);
  /** Opens the system colour picker on the hidden input; each colour chosen is applied (debounced). */
  const pickColor = (current: string | undefined, apply: (c: string) => void) => {
    const input = colorInput.current;
    if (!input) return;
    input.value = rgbOf(current) ?? "#808080";
    applyColor.current = apply;
    try {
      input.showPicker();
    } catch {
      input.click();
    }
  };
  return { colorInput, applyColor, colorTimer, pickColor };
}

/**
 * The Colour menu: recent colours, no colour, the swatches, the current custom colour and the picker.
 * `uniform` is false when the targets have different colours, so none is ticked.
 */
export const colorItems = (
  a: Pick<CanvasMenuActions, "pickColor">,
  current: string | undefined,
  set: (c: string | undefined) => void,
  uniform = true,
  noneLabel = t("No colour"),
): MenuItem[] => {
  const apply = (c: string | undefined) => {
    if (c) rememberColor(c);
    set(c);
  };
  const same = (value: string) => uniform && current?.toLowerCase() === value.toLowerCase();
  const named = (value: string) => COLOR_SWATCHES.find((s) => s.value.toLowerCase() === value.toLowerCase());
  const recent = useSettings
    .getState()
    .recentColors.map((value) => ({ value, hex: colorOf(value) }))
    .filter((x): x is { value: string; hex: string } => !!x.hex);
  const custom = uniform && current && !named(current) ? colorOf(current) : undefined;
  return [
    ...(recent.length ? [{ label: t("Recent"), disabled: true }] : []),
    ...recent.map((x) => ({
      label: named(x.value)?.name ?? x.hex,
      icon: swatch(x.hex),
      action: () => apply(x.value),
    })),
    ...(recent.length ? [{ label: "", separator: true }] : []),
    { label: noneLabel, checked: uniform && !colorOf(current), action: () => apply(undefined) },
    ...COLOR_SWATCHES.map((s) => ({
      label: s.name,
      icon: swatch(s.hex),
      checked: same(s.value),
      action: () => apply(s.value),
    })),
    ...(custom ? [{ label: custom, icon: swatch(custom), checked: true, action: () => apply(custom) }] : []),
    // The picker remembers only the colour it settles on (onChange below), not each one on the way.
    { label: t("Custom colour…"), icon: <Pipette size={14} />, action: () => a.pickColor(current, set) },
  ];
};

export const onNodeContextMenu = (a: CanvasMenuActions, e: ReactMouseEvent, n: FlowNode) => {
  e.preventDefault();
  const node = n.data.node;
  const items: MenuItem[] = [];
  // Right-clicking one of several selected cards styles them all (and colours the selected connections).
  const selected = a.nodesRef.current.filter((x) => x.selected).map((x) => x.data.node);
  const many = n.selected && selected.length > 1;
  const targets = many ? selected : [node];
  // Task cards look like the task: no shape, icon or text style of their own.
  const texts = targets.filter((x) => x.type === "text" && !x.task);
  const selectedEdges = many ? a.edgesRef.current.filter((x) => x.selected) : [];
  const targetEdges = selectedEdges.map((x) => x.id);
  /** The value every target has, or undefined when they differ. */
  const shared = <T,>(of: (x: CanvasNode) => T, among: CanvasNode[] = targets): T | undefined => {
    const first = among.length ? of(among[0]) : undefined;
    return among.every((x) => of(x) === first) ? first : undefined;
  };
  const setTargets = (ids: string[], key: string, value: unknown, fallback?: unknown) => {
    const set = new Set(ids);
    a.setNodes((ns) =>
      ns.map((x) =>
        set.has(x.id) ? { ...x, data: { ...x.data, node: withField(x.data.node, key, value, fallback) } } : x,
      ),
    );
    queueMicrotask(() => a.commitRef.current());
  };
  if (many)
    items.push(
      {
        label: targetEdges.length
          ? tn(targetEdges.length, "{cards} cards, {count} connections", "{cards} cards, {count} connections", {
              cards: targets.length,
            })
          : tn(targets.length, "{count} cards", "{count} cards"),
        disabled: true,
      },
      { label: "", separator: true },
    );
  if (!many && node.type === "file" && node.file)
    items.push({
      label: t("Open file"),
      action: () => void useWorkspace.getState().open(node.file!, { newTab: true }),
    });
  if (!many && node.type === "file" && node.file && kindOf(node.file) === "pdf")
    items.push({ label: t("Show page…"), action: () => void a.askPage(node.id, node.file!, pageOf(node)) });
  if (!many && node.type === "link" && node.url)
    items.push({ label: t("Open link in browser"), action: () => void openExternal(node.url!) });
  if (!many && typeof node.task === "string" && node.task) {
    const id = node.task;
    items.push({ label: t("Open on Board"), action: () => openBoardTask(id) });
  }
  if (!many && node.type === "group")
    items.push({
      label: t("Rename group"),
      action: async () => {
        const label = await useUi.getState().askText({ title: t("Group label"), value: node.label ?? "" });
        if (label !== null) a.setNodeField(node.id, { label });
      },
    });
  if (texts.length) {
    const ids = texts.map((x) => x.id);
    const setNode = (key: string, value: unknown, fallback?: unknown) => setTargets(ids, key, value, fallback);
    const shape = shared((x) => (isShape(x.shape) ? x.shape : undefined), texts);
    const sameShape = texts.every((x) => (isShape(x.shape) ? x.shape : undefined) === shape);
    const icon = shared((x) => x.icon, texts);
    const sameIcon = texts.every((x) => x.icon === icon);
    items.push({
      label: t("Shape"),
      children: [
        { label: t("Card (no shape)"), checked: sameShape && !shape, action: () => setNode("shape", undefined) },
        ...SHAPE_GROUPS.map((g) => ({
          label: g,
          children: SHAPES.filter((sh) => sh.group === g).map((sh) => ({
            label: sh.label,
            checked: shape === sh.name,
            action: () => setNode("shape", sh.name),
          })),
        })),
      ],
    });
    items.push({
      label: t("Icon"),
      children: [
        { label: t("No icon"), checked: sameIcon && !icon, action: () => setNode("icon", undefined) },
        ...ICON_NAMES.map((name) => {
          const Glyph = ICONS[name];
          return {
            label: iconLabel(name),
            icon: <Glyph size={16} strokeWidth={1.75} />,
            checked: icon === name,
            action: () => setNode("icon", name),
          };
        }),
      ],
    });
    const shaped = texts.filter((x) => isShape(x.shape));
    if (shaped.length) {
      const border = shared((x) => x.border ?? "solid", shaped);
      items.push({
        label: t("Border"),
        children: BORDERS.map((b) => ({
          label: b[0].toUpperCase() + b.slice(1),
          checked: border === b,
          action: () =>
            setTargets(
              shaped.map((x) => x.id),
              "border",
              b,
              "solid",
            ),
        })),
      });
    }
  }
  // Text size and alignment: text cards and shapes with a label (not stickers or timing diagrams).
  const styled = texts.filter(
    (x) => !(isShape(x.shape) && (LABELLESS.has(x.shape) || x.shape === "sticker" || x.shape === "timing")),
  );
  if (styled.length) {
    const ids = styled.map((x) => x.id);
    const size = shared((x) => textSizeOf(x), styled);
    const align = shared((x) => textAlignOf(x) ?? (isShape(x.shape) ? "center" : "left"), styled);
    const valign = shared((x) => verticalAlignOf(x) ?? defaultVerticalAlign(x), styled);
    items.push({
      label: t("Text"),
      children: [
        ...[
          [t("Small"), "small"],
          [tc("canvas card size", "Medium"), "medium"],
          [t("Large"), "large"],
          [t("Extra large"), "x-large"],
        ].map(([label, name]) => ({
          label,
          checked: size === TEXT_SIZES[name],
          action: () => a.setCardsField(ids, "textSize", name, "medium"),
        })),
        { label: "", separator: true },
        ...[
          [t("Align left"), "left"],
          [t("Centre"), "center"],
          [t("Align right"), "right"],
        ].map(([label, name]) => ({
          label,
          checked: align === name,
          // The default for the card (left, or centred in a shape) is stored as no field.
          action: () =>
            a.editDoc((doc) => ({
              ...doc,
              nodes: doc.nodes.map((x) =>
                ids.includes(x.id) ? withField(x, "textAlign", name, isShape(x.shape) ? "center" : "left") : x,
              ),
            })),
        })),
        { label: "", separator: true },
        ...[
          [t("Top"), "top"],
          [t("Middle"), "middle"],
          [t("Bottom"), "bottom"],
        ].map(([label, name]) => ({
          label,
          checked: valign === name,
          action: () =>
            a.editDoc((doc) => ({
              ...doc,
              nodes: doc.nodes.map((x) =>
                ids.includes(x.id) ? withField(x, "verticalAlign", name, defaultVerticalAlign(x)) : x,
              ),
            })),
        })),
        { label: "", separator: true },
        {
          label: t("Fit to text"),
          disabled: styled.every((x) => isLocked(x)),
          action: () => a.fitToText(styled.filter((x) => !isLocked(x)).map((x) => x.id)),
        },
      ],
    });
  }
  const color = shared((x) => x.color);
  items.push(
    {
      label: t("Colour"),
      children: colorItems(
        a,
        color,
        (c) => {
          if (targetEdges.length) setEdgesField(a, targetEdges, { color: c });
          setTargets(
            targets.map((x) => x.id),
            "color",
            c,
          );
        },
        targets.every((x) => x.color === color) &&
          selectedEdges.every((x) => (x.data?.edge as CanvasEdge | undefined)?.color === color),
      ),
    },
    { label: "", separator: true },
  );
  // Arrange: only cards that aren't locked move.
  const movable = targets.filter((x) => !isLocked(x));
  if (many) items.push(...a.arrangeItems(movable, node.id), { label: "", separator: true });
  const ids = targets.map((x) => x.id);
  items.push(
    { label: t("Bring to front"), action: () => a.editDoc((doc) => reorderNodes(doc, ids, "front")) },
    { label: t("Send to back"), action: () => a.editDoc((doc) => reorderNodes(doc, ids, "back")) },
  );
  const anyUnlocked = targets.some((x) => !isLocked(x));
  items.push({
    label: anyUnlocked ? t("Lock") : t("Unlock"),
    icon: <Lock size={14} />,
    action: () => a.setCardsField(ids, "locked", anyUnlocked ? true : undefined),
  });
  // Text cards (sticky notes and the like) can become Board tasks.
  const taskable = targets.filter((x) => growsToFit(x) && cardTaskFields(x.text ?? ""));
  if (taskable.length)
    items.push({
      label: taskable.length === 1 ? t("Make Board task…") : t("Make {count} Board tasks…", { count: taskable.length }),
      icon: <KanbanSquare size={14} />,
      action: () => void a.makeBoardTasks(taskable.map((x) => x.id)),
    });
  // A note for the AI: one card at a time (task cards follow their task, so they take none).
  if (!many && !(node.type === "text" && node.task)) {
    const note = aiNoteOf(node);
    items.push({
      label: note ? t("Edit note for AI…") : t("Note for AI…"),
      icon: <Bot size={14} />,
      action: () => void a.editAiNote(node.id, note),
    });
    if (note)
      items.push({ label: t("Remove note for AI"), action: () => a.setCardsField([node.id], "aiNote", undefined) });
  }
  items.push({ label: "", separator: true });
  items.push({
    label: t("Duplicate"),
    shortcut: "⌘D",
    action: () => a.duplicate(new Set(ids)),
  });
  const deletable = movable.map((x) => x.id);
  items.push({
    label: t("Delete"),
    danger: true,
    disabled: !deletable.length,
    action: () =>
      a.onNodesChange(new NodeChangeset<FlowNode>(deletable.map((id) => ({ type: "remove" as const, id })))),
  });
  useUi.getState().showMenu(e.clientX, e.clientY, items);
};

/** Sets fields on the connections `ids` in one step; `patch` may depend on each connection. */
export const setEdgesField = (
  a: Pick<CanvasMenuActions, "nodesRef" | "setEdges" | "commitRef">,
  ids: string[],
  patch: Partial<CanvasEdge> | ((edge: CanvasEdge) => Partial<CanvasEdge>),
  fallback?: Record<string, unknown>,
) => {
  const set = new Set(ids);
  a.setEdges((es) =>
    es.map((x) => {
      if (!set.has(x.id)) return x;
      let orig = { ...((x.data?.edge as CanvasEdge) ?? {}) } as CanvasEdge;
      const fields = typeof patch === "function" ? patch(orig) : patch;
      for (const [k, v] of Object.entries(fields)) orig = withField(orig, k, v, fallback?.[k]);
      const byId = new Map(a.nodesRef.current.map((n) => [n.id, n.data.node]));
      const next = toFlowEdge(orig, byId);
      const loaded = (x.data as DiagramEdgeData | undefined)?.loaded;
      return {
        ...next,
        data: { ...(next.data as DiagramEdgeData), loaded },
        sourceHandle: x.sourceHandle,
        targetHandle: x.targetHandle,
        // Still selected, so the next menu on the selection styles all of it again.
        selected: x.selected,
      };
    }),
  );
  queueMicrotask(() => a.commitRef.current());
};

export const onEdgeContextMenu = (a: CanvasMenuActions, e: ReactMouseEvent, edge: Edge) => {
  e.preventDefault();
  const current = (edge.data?.edge as CanvasEdge | undefined) ?? ({} as CanvasEdge);
  // Right-clicking one of several selected connections styles them all.
  const selected = a.edgesRef.current.filter((x) => x.selected);
  const many = !!edge.selected && selected.length > 1;
  const targets = (many ? selected : [edge]).map((x) => (x.data?.edge as CanvasEdge | undefined) ?? ({} as CanvasEdge));
  const ids = many ? selected.map((x) => x.id) : [edge.id];
  const setEdgeField = (
    patch: Partial<CanvasEdge> | ((edge: CanvasEdge) => Partial<CanvasEdge>),
    fallback?: Record<string, unknown>,
  ) => setEdgesField(a, ids, patch, fallback);
  /** The value every target has, or undefined when they differ. */
  const shared = <T,>(of: (x: CanvasEdge) => T, among: CanvasEdge[] = targets): T | undefined => {
    const first = among.length ? of(among[0]) : undefined;
    return among.every((x) => of(x) === first) ? first : undefined;
  };
  const route = shared((x) => x.route ?? "curved");
  const line = shared((x) => x.line ?? "solid");
  const fromEnd = shared((x) => edgeEnds(x).from);
  const toEnd = shared((x) => edgeEnds(x).to);
  const thickness = shared((x) => x.thickness ?? 2);
  const color = shared((x) => x.color);
  const labelled = targets.filter((x) => x.label || x.fromLabel || x.toLabel);
  const labelColor = shared((x) => x.labelColor, labelled);
  const single: MenuItem[] = [
    {
      label: t("Edit label"),
      action: async () => {
        const label = await useUi
          .getState()
          .askText({ title: t("Connection label"), value: typeof edge.label === "string" ? edge.label : "" });
        if (label !== null) setEdgeField({ label: label || undefined });
      },
    },
    {
      label: flowsOf(current).length ? t("Flows: {list}…", { list: flowsOf(current).join(", ") }) : t("Flows…"),
      action: async () => {
        const text = await useUi.getState().askText({
          title: t("Flows through this connection (comma-separated, e.g. A, B)"),
          value: flowsOf(current).join(", "),
        });
        if (text === null) return;
        const flows = parseFlows(text);
        setEdgeField({ flows: flows.length ? flows : undefined });
      },
    },
    {
      label: t("Labels at the ends…"),
      action: async () => {
        const fromLabel = await useUi
          .getState()
          .askText({ title: t("Label at the start (e.g. 1)"), value: current.fromLabel ?? "" });
        if (fromLabel === null) return;
        const toLabel = await useUi
          .getState()
          .askText({ title: t("Label at the end (e.g. 1..*)"), value: current.toLabel ?? "" });
        if (toLabel === null) return;
        setEdgeField({ fromLabel: fromLabel || undefined, toLabel: toLabel || undefined });
      },
    },
  ];
  // An arrow between two Board task cards can stand for a dependency on the Board.
  const byId = new Map(a.nodesRef.current.map((n) => [n.id, n.data.node]));
  const pair = many ? null : taskPair(byId.get(edge.source), byId.get(edge.target));
  useUi.getState().showMenu(e.clientX, e.clientY, [
    ...(pair ? [a.dependencyItem(pair), { label: "", separator: true }] : []),
    ...(many
      ? [
          { label: t("{count} connections", { count: ids.length }), disabled: true },
          { label: "", separator: true },
        ]
      : single),
    {
      label: t("Path"),
      children: [
        [t("Curved"), "curved"],
        [t("Straight"), "straight"],
        [t("Around cards"), "orthogonal"],
      ].map(([label, r]) => ({
        label,
        checked: route === r,
        action: () => setEdgeField({ route: r }, { route: "curved" }),
      })),
    },
    {
      label: t("Line"),
      children: LINES.map((l) => ({
        label: l[0].toUpperCase() + l.slice(1),
        checked: line === l,
        action: () => setEdgeField({ line: l }, { line: "solid" }),
      })),
    },
    {
      label: tc("the start of an arrow", "Start"),
      children: ENDS.map((x) => ({
        label: x.label,
        checked: fromEnd === x.name,
        action: () => setEdgeField({ fromEnd: x.name }, { fromEnd: "none" }),
      })),
    },
    {
      label: tc("the end of an arrow", "End"),
      children: ENDS.map((x) => ({
        label: x.label,
        checked: toEnd === x.name,
        action: () => setEdgeField({ toEnd: x.name }, { toEnd: "arrow" }),
      })),
    },
    {
      label: t("Reverse direction"),
      action: () =>
        setEdgeField(
          (x) => {
            const ends = edgeEnds(x);
            return { fromEnd: ends.to, toEnd: ends.from, fromLabel: x.toLabel, toLabel: x.fromLabel };
          },
          { fromEnd: "none", toEnd: "arrow" },
        ),
    },
    {
      label: t("Thickness"),
      children: [
        [t("Thin"), 1],
        [t("Normal"), 2],
        [t("Thick"), 4],
      ].map(([label, w]) => ({
        label: label as string,
        checked: thickness === w,
        action: () => setEdgeField({ thickness: w as number }, { thickness: 2 }),
      })),
    },
    {
      label: t("Colour"),
      children: colorItems(
        a,
        color,
        (c) => setEdgeField({ color: c }),
        targets.every((x) => x.color === color),
      ),
    },
    ...(labelled.length
      ? [
          {
            label: t("Label colour"),
            children: colorItems(
              a,
              labelColor,
              (c) =>
                setEdgesField(
                  a,
                  labelled.map((x) => x.id),
                  { labelColor: c },
                ),
              labelled.every((x) => x.labelColor === labelColor),
              t("Same as text"),
            ),
          },
        ]
      : []),
    { label: "", separator: true },
    {
      label: many ? t("Delete connections") : t("Delete connection"),
      danger: true,
      action: () => a.onEdgesChange(new EdgeChangeset<Edge>(ids.map((id) => ({ type: "remove" as const, id })))),
    },
  ]);
};
