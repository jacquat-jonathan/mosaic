import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Maximize, Minus, Plus } from "lucide-react";
import { api } from "../ipc/api";
import { errorMessage, type LinkGraph } from "../ipc/types";
import { useVault } from "../state/vault";
import { useSettledRevision } from "../state/settledRevision";
import { useWorkspace } from "../state/workspace";
import { adjacency, filterGraph, graphFolders, graphTags, localGraph } from "../graph/graph";
import { useGraphLayout } from "../graph/useGraphLayout";
import { vaultStorageKey } from "../state/vaultStorage";
import { Badge, Button, IconButton, Notice, SegmentedControl, Switch } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import "./graphView.css";
import { t, tn } from "../i18n";
import { number } from "../i18n/format";

type Scope = "local" | "vault";
interface View {
  x: number;
  y: number;
  k: number;
}

const DEPTHS = [
  { value: "1", label: "1" },
  { value: "2", label: "2" },
  { value: "3", label: "3" },
] as const;

const notesCount = (n: number) => tn(n, "{count} note", "{count} notes", { count: number(n) });

/** The folder and tag the graph was last narrowed to in this vault ("" for all). */
interface Narrowing {
  folder: string;
  tag: string;
}

function savedNarrowing(root: string | undefined): Narrowing {
  try {
    const saved = root ? JSON.parse(localStorage.getItem(vaultStorageKey("graph-filter", root)) ?? "{}") : {};
    return {
      folder: typeof saved?.folder === "string" ? saved.folder : "",
      tag: typeof saved?.tag === "string" ? saved.tag : "",
    };
  } catch {
    return { folder: "", tag: "" };
  }
}

function saveNarrowing(root: string | undefined, value: Narrowing) {
  if (!root) return;
  try {
    localStorage.setItem(vaultStorageKey("graph-filter", root), JSON.stringify(value));
  } catch {
    // Storage unavailable: the choice lasts while the view is open.
  }
}

/** Labels appear for every note once zoomed in this far; before that only for highlighted notes. */
const LABEL_ZOOM = 0.9;

/**
 * The link graph: every note as a dot and every link as a line, for the whole vault or for the notes
 * within a few links of `note`. Click a note to open it (⌘-click: in a new tab).
 */
export function GraphView({ note }: { note: string | null }) {
  const root = useVault((s) => s.vault?.root);
  // The whole link graph is fetched once per burst of saves, and not behind a hidden window.
  const revision = useSettledRevision();
  const [graph, setGraph] = useState<LinkGraph | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [scope, setScope] = useState<Scope>(note ? "local" : "vault");
  const [depth, setDepth] = useState<"1" | "2" | "3">("1");
  const [orphans, setOrphans] = useState(true);
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState("");
  const [hover, setHover] = useState<string | null>(null);
  const [narrowing, setNarrowing] = useState<Narrowing>(() => savedNarrowing(root));
  useEffect(() => setNarrowing(savedNarrowing(root)), [root]);
  const narrow = (change: Partial<Narrowing>) => {
    const next = { ...narrowing, ...change };
    setNarrowing(next);
    saveNarrowing(root, next);
  };

  useEffect(() => {
    let live = true;
    setProblem(null);
    // Saves bump the revision constantly; an unchanged graph keeps its object, so nothing re-lays out.
    api.linkGraph().then(
      (value) => live && setGraph((prev) => (prev && sameGraph(prev, value) ? prev : value)),
      (cause) => live && setProblem(errorMessage(cause)),
    );
    return () => {
      live = false;
    };
  }, [root, revision, tick]);

  const local = scope === "local" && !!note;
  const centerKnown = !!note && !!graph?.nodes.some((n) => n.id === note);
  const folders = useMemo(() => (graph ? graphFolders(graph) : []), [graph]);
  const tags = useMemo(() => (graph ? graphTags(graph) : []), [graph]);
  // A remembered folder or tag no longer in the vault narrows nothing (and is kept for when it's back).
  const folder = folders.includes(narrowing.folder) ? narrowing.folder : "";
  const tag = tags.find((t) => t.tag.toLowerCase() === narrowing.tag.toLowerCase())?.tag ?? "";
  const shown = useMemo(() => {
    if (!graph) return null;
    if (local) {
      if (!centerKnown) return { nodes: [], edges: [] };
      const around = localGraph(filterGraph(graph, { orphans: true, missing }, note), note, Number(depth));
      return filterGraph(around, { orphans: true, missing: true, folder, tag }, note);
    }
    return filterGraph(graph, { orphans, missing, folder, tag }, note ?? undefined);
  }, [graph, local, centerKnown, note, depth, orphans, missing, folder, tag]);
  // A large graph is laid out in a worker: `layingOut` until its positions arrive.
  const { positions, pending: layingOut } = useGraphLayout(shown);
  const neighbours = useMemo(() => (shown ? adjacency(shown) : new Map<string, Set<string>>()), [shown]);

  const svg = useRef<SVGSVGElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const fitGraph = useCallback(() => {
    const box = svg.current?.getBoundingClientRect();
    const width = box?.width || 800,
      height = box?.height || 600;
    if (!positions.size) return setView({ x: width / 2, y: height / 2, k: 1 });
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const p of positions.values()) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    const pad = 60;
    const k = Math.min(2, Math.max(0.05, Math.min(width / (maxX - minX + pad * 2), height / (maxY - minY + pad * 2))));
    setView({ x: width / 2 - ((minX + maxX) / 2) * k, y: height / 2 - ((minY + maxY) / 2) * k, k });
  }, [positions]);
  // Fit when the graph first shows and when its scope changes, not when a save changes a link.
  // Nor before a large graph has its positions: there is nothing to fit yet.
  const scopeKey = shown && !layingOut ? `${root}\0${local ? `${note}\0${depth}` : ""}` : null;
  const fittedFor = useRef<string | null>(null);
  useEffect(() => {
    if (scopeKey === null || fittedFor.current === scopeKey) return;
    fittedFor.current = scopeKey;
    fitGraph();
  }, [fitGraph, scopeKey]);

  const zoomBy = useCallback(
    (factor: number, cx?: number, cy?: number) =>
      setView((v) => {
        const box = svg.current?.getBoundingClientRect();
        const px = cx ?? (box?.width ?? 0) / 2,
          py = cy ?? (box?.height ?? 0) / 2;
        const k = Math.min(4, Math.max(0.05, v.k * factor));
        return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
      }),
    [],
  );
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    // A non-passive listener, so the wheel zooms the graph instead of scrolling the pane.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = el.getBoundingClientRect();
      zoomBy(Math.exp(-event.deltaY * 0.002), event.clientX - box.left, event.clientY - box.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    // No pointer capture: it would retarget the click that opens a note to the canvas.
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
  };
  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = event.clientX - d.x,
      dy = event.clientY - d.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    d.moved = true;
    d.x = event.clientX;
    d.y = event.clientY;
    setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };
  const onPointerUp = () => {
    // Keep `moved` until the click that ends a drag has been ignored.
    setTimeout(() => (drag.current = null), 0);
  };

  const open = (path: string, newTab: boolean) => {
    if (drag.current?.moved) return;
    useWorkspace
      .getState()
      .open(path, { newTab })
      .catch((cause) => setProblem(errorMessage(cause)));
  };

  const needle = query.trim().toLowerCase();
  const focus = hover ?? (local ? note : null);
  const noteName = note?.split("/").pop()?.replace(/\.md$/, "");
  const k = view.k;
  const openRef = useRef(open);
  openRef.current = open;

  // Panning changes only the translation, so the elements below are rebuilt only when what they
  // show changes, not on every pointer move.
  const edges = useMemo(
    () =>
      shown?.edges.map((e) => {
        const a = positions.get(e.source),
          b = positions.get(e.target);
        if (!a || !b) return null;
        const on = !!focus && (e.source === focus || e.target === focus);
        return (
          <line
            key={`${e.source}\n${e.target}`}
            className={`graph-edge${on ? " lit" : ""}${focus && !on ? " dim" : ""}`}
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            strokeWidth={1 / Math.sqrt(k)}
          />
        );
      }),
    [shown, positions, focus, k],
  );
  const nodes = useMemo(() => {
    const matches = (title: string, id: string) =>
      !needle || title.toLowerCase().includes(needle) || id.toLowerCase().includes(needle);
    const lit = (id: string) => !focus || id === focus || !!neighbours.get(focus)?.has(id);
    const degree = (id: string) => neighbours.get(id)?.size ?? 0;
    return shown?.nodes.map((n) => {
      const p = positions.get(n.id);
      if (!p) return null;
      const r = 4 + Math.min(10, Math.sqrt(degree(n.id)) * 1.6);
      const hit = matches(n.title, n.id);
      const highlighted = lit(n.id) && hit;
      const showLabel = k >= LABEL_ZOOM || (!!focus && lit(n.id)) || (!!needle && hit);
      const classes = [
        "graph-node",
        n.missing && "missing",
        n.id === note && "current",
        n.id === hover && "hover",
        !highlighted && "dim",
      ]
        .filter(Boolean)
        .join(" ");
      const label = n.missing ? t("{title} (not created yet)", { title: n.title }) : n.title;
      return (
        // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
        <g
          key={n.id}
          className={classes}
          transform={`translate(${p.x} ${p.y})`}
          role={n.path ? "button" : "img"}
          tabIndex={n.path ? 0 : -1}
          aria-label={tn(degree(n.id), "{label}, {count} linked notes", "{label}, {count} linked notes", { label })}
          onPointerEnter={() => setHover(n.id)}
          onPointerLeave={() => setHover((h) => (h === n.id ? null : h))}
          onFocus={() => setHover(n.id)}
          onBlur={() => setHover((h) => (h === n.id ? null : h))}
          onClick={(event) => n.path && openRef.current(n.path, event.metaKey)}
          onKeyDown={(event) => {
            if (n.path && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
              openRef.current(n.path, event.metaKey);
            }
          }}
        >
          <title>{n.path ?? label}</title>
          {/* A larger invisible target that also reaches the label, so small dots are easy to hit. */}
          <circle className="graph-hit" r={r + 8} />
          <circle r={r} />
          {showLabel && (
            <text y={r + 13} fontSize={12 / Math.max(k, 0.6)}>
              {n.title}
            </text>
          )}
        </g>
      );
    });
  }, [shown, positions, focus, neighbours, needle, note, hover, k]);

  return (
    <DesignSystemScope className="graph-view">
      <div className="graph-toolbar">
        <div className="graph-options" role="group" aria-label={t("Graph options")}>
          {note && (
            <SegmentedControl<Scope>
              label={t("Graph scope")}
              value={scope}
              options={[
                { value: "local", label: t("Around {noteName}", { noteName }) },
                { value: "vault", label: t("Whole vault") },
              ]}
              onChange={setScope}
            />
          )}
          {local && (
            <span className="graph-option">
              {t("Depth")}
              <SegmentedControl<"1" | "2" | "3">
                label={t("Links away from the note")}
                value={depth}
                options={DEPTHS}
                onChange={setDepth}
              />
            </span>
          )}
          {!local && (
            <span className="graph-option">
              <Switch label={t("Show notes without links")} checked={orphans} onCheckedChange={setOrphans} />
              {t("Unlinked notes")}
            </span>
          )}
          <span className="graph-option">
            <Switch label={t("Show notes that don't exist yet")} checked={missing} onCheckedChange={setMissing} />
            {t("Missing notes")}
          </span>
          <span className="graph-option">
            {t("Folder")}
            <select
              className="mds-input graph-select"
              aria-label={t("Show notes in folder")}
              value={folder}
              onChange={(event) => narrow({ folder: event.target.value })}
            >
              <option value="">{t("All folders")}</option>
              {folders.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </span>
          <span className="graph-option">
            {t("Tag")}
            <select
              className="mds-input graph-select"
              aria-label={t("Show notes with tag")}
              value={tag}
              onChange={(event) => narrow({ tag: event.target.value })}
            >
              <option value="">{t("All tags")}</option>
              {tags.map((t) => (
                <option key={t.tag} value={t.tag}>
                  #{t.tag} ({t.count})
                </option>
              ))}
            </select>
          </span>
          <input
            className="mds-input graph-filter"
            type="search"
            placeholder={t("Highlight notes…")}
            aria-label={t("Highlight notes by name")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {shown && (
            <Badge title={t("Notes and links shown")}>
              {notesCount(shown.nodes.length)} ·{" "}
              {tn(shown.edges.length, "{count} link", "{count} links", { count: number(shown.edges.length) })}
            </Badge>
          )}
        </div>
        <div className="graph-zoom">
          <IconButton label={t("Zoom in")} onClick={() => zoomBy(1.25)}>
            <Plus size={14} />
          </IconButton>
          <IconButton label={t("Zoom out")} onClick={() => zoomBy(0.8)}>
            <Minus size={14} />
          </IconButton>
          <IconButton label={t("Fit graph")} onClick={fitGraph}>
            <Maximize size={14} />
          </IconButton>
        </div>
      </div>
      {problem && (
        <Notice tone="error">
          {problem}
          <Button variant="secondary" onClick={() => setTick((t) => t + 1)}>
            {t("Retry")}
          </Button>
        </Notice>
      )}
      {!graph && !problem && (
        <p className="mds-hint graph-status" role="status">
          {t("Loading graph…")}
        </p>
      )}
      {layingOut && (
        <p className="mds-hint graph-status" role="status">
          {tn(shown?.nodes.length ?? 0, "Laying out {count} note…", "Laying out {count} notes…", {
            count: number(shown?.nodes.length ?? 0),
          })}
        </p>
      )}
      {graph && local && !centerKnown && (
        <Notice>
          {t("{note} is no longer in the vault.", { note })}
          <Button variant="secondary" onClick={() => setScope("vault")}>
            {t("Show whole vault")}
          </Button>
        </Notice>
      )}
      {shown && !shown.nodes.length && !(local && !centerKnown) && (
        <p className="mds-hint graph-status">
          {folder || tag
            ? t("No notes match this folder and tag.")
            : t("No notes to show. Link notes with [[double brackets]] to see them here.")}
        </p>
      )}
      <svg
        ref={svg}
        className="graph-canvas"
        role="group"
        aria-label={local ? t("Notes linked to {noteName}", { noteName }) : t("Link graph of the vault")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerUp}
      >
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {edges}
          {nodes}
        </g>
      </svg>
    </DesignSystemScope>
  );
}

/** Same notes and links, so a refetch after an unrelated save needs no new layout. */
function sameGraph(a: LinkGraph, b: LinkGraph): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
