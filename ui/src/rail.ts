// The left bar's items, their customizable sections, order and visibility. Any movable item (sidebar
// destinations and workspace views) can live in any section and be dragged freely between sections.
// Settings is always shown; Send feedback stays pinned to the bottom.

import { msg, t, type MessageKey } from "./i18n";

export const SIDEBAR_ITEMS = ["notes", "find", "ai"] as const;
export const VIEW_ITEMS = ["board", "todo", "calendar", "graph", "notifications"] as const;
export const MOVABLE_ITEMS = [...SIDEBAR_ITEMS, ...VIEW_ITEMS] as const;
/** Shown or hidden, never moved: pinned to the bottom of the bar. */
export const PINNED_ITEMS = ["feedback"] as const;

export type SidebarItem = (typeof SIDEBAR_ITEMS)[number];
export type ViewItem = (typeof VIEW_ITEMS)[number];
export type MovableRailItem = (typeof MOVABLE_ITEMS)[number];
export type RailItem = MovableRailItem | (typeof PINNED_ITEMS)[number];

export interface RailSection {
  id: string;
  title: string;
  items: MovableRailItem[];
}

export interface RailLayout {
  /** Ordered sections shown in the bar (each non-empty section gets a divider above it except the first). */
  sections: RailSection[];
  hidden: RailItem[];
}

/** Shown with `t()`. */
export const RAIL_LABELS: Record<RailItem, MessageKey> = {
  notes: msg("Files"),
  find: msg("Find"),
  ai: msg("AI"),
  board: msg("Board"),
  todo: msg("To-do list"),
  calendar: msg("Calendar"),
  graph: msg("Graph view"),
  notifications: msg("Notifications"),
  feedback: msg("Send feedback"),
};

export const DEFAULT_RAIL: RailLayout = {
  sections: [
    { id: "sidebars", title: msg("Sidebars"), items: [...SIDEBAR_ITEMS] },
    { id: "views", title: msg("Views"), items: [...VIEW_ITEMS] },
  ],
  hidden: [],
};

/** The titles the default sections are stored with (English, whatever the interface language), and
 *  the title each shows. Stored titles are never rewritten. */
const DEFAULT_SECTION_TITLES: Record<string, [stored: string, shown: MessageKey]> = {
  sidebars: ["Sidebars", msg("Sidebars")],
  views: ["Views", msg("Views")],
};

/** The title a section shows. A default section whose stored title is still its default shows the
 *  default title in the interface's language; any other title is the person's own and shows as it is. */
export function sectionTitle(section: RailSection): string {
  const [stored, shown] = DEFAULT_SECTION_TITLES[section.id] ?? [];
  return shown !== undefined && section.title === stored ? t(shown) : section.title;
}

const ALL: readonly string[] = [...MOVABLE_ITEMS, ...PINNED_ITEMS];

export const isSidebarItem = (id: RailItem): id is SidebarItem => (SIDEBAR_ITEMS as readonly string[]).includes(id);
export const isViewItem = (id: RailItem): id is ViewItem => (VIEW_ITEMS as readonly string[]).includes(id);
export const isMovable = (id: RailItem): id is MovableRailItem => (MOVABLE_ITEMS as readonly string[]).includes(id);

/** Keeps a saved order's known items, drops unknown ones and puts items it doesn't list yet (added by a
 *  newer version) at their default place, after the items that come before them by default. */
function orderGroup<T extends string>(saved: unknown, defaults: readonly T[]): T[] {
  const kept = (Array.isArray(saved) ? saved : []).filter(
    (id, at, all): id is T => defaults.includes(id as T) && all.indexOf(id) === at,
  );
  for (const [at, id] of defaults.entries()) {
    if (kept.includes(id)) continue;
    const before = defaults.slice(0, at).filter((other) => kept.includes(other));
    const after = before.length ? kept.indexOf(before[before.length - 1]) + 1 : 0;
    kept.splice(after, 0, id);
  }
  return kept;
}

/** Inserts any newly introduced movable items that weren't in a saved custom-sections layout. */
function insertMissingItems(sections: RailSection[]): RailSection[] {
  const present = new Set<MovableRailItem>(sections.flatMap((section) => section.items));
  const next = sections.map((section) => ({ ...section, items: [...section.items] }));
  const insertInOrder = (defaults: readonly MovableRailItem[], preferredSectionId: string) => {
    for (const [at, id] of defaults.entries()) {
      if (present.has(id)) continue;
      // Place right after the closest default predecessor that is already present.
      const prev = defaults
        .slice(0, at)
        .reverse()
        .find((other) => present.has(other));
      if (prev) {
        const host = next.find((section) => section.items.includes(prev));
        if (host) {
          host.items.splice(host.items.indexOf(prev) + 1, 0, id);
          present.add(id);
          continue;
        }
      }
      const preferred = next.find((section) => section.id === preferredSectionId) ?? next[next.length - 1];
      preferred.items.push(id);
      present.add(id);
    }
  };
  insertInOrder(SIDEBAR_ITEMS, "sidebars");
  insertInOrder(VIEW_ITEMS, "views");
  return next;
}

export function sanitizeRail(raw: unknown): RailLayout {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const hidden = (Array.isArray(r.hidden) ? r.hidden : []).filter(
    (id, at, all): id is RailItem => typeof id === "string" && ALL.includes(id) && all.indexOf(id) === at,
  );

  // New format: ordered customizable sections.
  if (Array.isArray(r.sections)) {
    const seenIds = new Set<string>();
    const seenItems = new Set<MovableRailItem>();
    const sections: RailSection[] = [];
    for (const [index, entry] of r.sections.entries()) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const rawId = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `section-${index + 1}`;
      let id = rawId;
      for (let suffix = 2; seenIds.has(id); suffix++) id = `${rawId}-${suffix}`;
      seenIds.add(id);
      const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : `Section ${index + 1}`;
      const items: MovableRailItem[] = [];
      if (Array.isArray(obj.items)) {
        for (const item of obj.items) {
          if (typeof item === "string" && isMovable(item as RailItem) && !seenItems.has(item as MovableRailItem)) {
            seenItems.add(item as MovableRailItem);
            items.push(item as MovableRailItem);
          }
        }
      }
      sections.push({ id, title, items });
    }
    if (!sections.length) {
      return {
        sections: DEFAULT_RAIL.sections.map((section) => ({ ...section, items: [...section.items] })),
        hidden,
      };
    }
    return { sections: insertMissingItems(sections), hidden };
  }

  // Legacy format (`{ sidebar, views, hidden }`): migrate seamlessly into the two default sections.
  if (Array.isArray(r.sidebar) || Array.isArray(r.views)) {
    return {
      sections: [
        { id: "sidebars", title: msg("Sidebars"), items: orderGroup(r.sidebar, SIDEBAR_ITEMS) },
        { id: "views", title: msg("Views"), items: orderGroup(r.views, VIEW_ITEMS) },
      ],
      hidden,
    };
  }

  return {
    sections: DEFAULT_RAIL.sections.map((section) => ({ ...section, items: [...section.items] })),
    hidden,
  };
}

export function sectionOf(layout: RailLayout, id: RailItem): RailSection | null {
  if (!isMovable(id)) return null;
  return layout.sections.find((section) => section.items.includes(id)) ?? null;
}

/** Moves `id` into `targetSectionId` at `index` (clamped; defaults to the end of that section). */
export function moveToSection(layout: RailLayout, id: RailItem, targetSectionId: string, index?: number): RailLayout {
  if (!isMovable(id)) return layout;
  const targetExists = layout.sections.some((section) => section.id === targetSectionId);
  if (!targetExists) return layout;
  const sections = layout.sections.map((section) => {
    const without = section.items.filter((other) => other !== id);
    if (section.id !== targetSectionId) return { ...section, items: without };
    const at = index === undefined ? without.length : Math.max(0, Math.min(without.length, index));
    without.splice(at, 0, id);
    return { ...section, items: without };
  });
  return { ...layout, sections };
}

/** Moves `id` directly before or after `targetId` (into `targetId`'s section). */
export function moveRelativeTo(layout: RailLayout, id: RailItem, targetId: RailItem, after: boolean): RailLayout {
  if (!isMovable(id) || !isMovable(targetId) || id === targetId) return layout;
  const targetSection = sectionOf(layout, targetId);
  if (!targetSection) return layout;
  const without = targetSection.items.filter((other) => other !== id);
  const at = without.indexOf(targetId);
  if (at < 0) return layout;
  return moveToSection(layout, id, targetSection.id, at + (after ? 1 : 0));
}

/** Moves `id` one step up (-1) or down (+1) across the bar (crossing section boundaries at section edges),
 *  skipping hidden items when moving within a section so a click is never wasted. */
export function moveBy(layout: RailLayout, id: RailItem, step: -1 | 1): RailLayout {
  if (!isMovable(id)) return layout;
  const sectionIndex = layout.sections.findIndex((section) => section.items.includes(id));
  if (sectionIndex < 0) return layout;
  const section = layout.sections[sectionIndex];
  const shown = section.items.filter((other) => other === id || !layout.hidden.includes(other));
  const shownAt = shown.indexOf(id);
  const neighbor = shown[shownAt + step];
  if (neighbor) {
    return moveToSection(layout, id, section.id, section.items.indexOf(neighbor));
  }
  const nextSection = layout.sections[sectionIndex + step];
  if (!nextSection) return layout;
  // Moving up out of a section lands at the end of the previous section; moving down lands at the start of the next.
  return moveToSection(layout, id, nextSection.id, step === -1 ? nextSection.items.length : 0);
}

export function canMove(layout: RailLayout, id: RailItem, step: -1 | 1): boolean {
  if (!isMovable(id)) return false;
  const next = moveBy(layout, id, step);
  return JSON.stringify(next.sections) !== JSON.stringify(layout.sections);
}

export function addSection(layout: RailLayout, title: string): RailLayout {
  const trimmed = title.trim();
  if (!trimmed) return layout;
  const base =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "section";
  const existing = new Set(layout.sections.map((section) => section.id));
  let id = base;
  for (let suffix = 2; existing.has(id); suffix++) id = `${base}-${suffix}`;
  return { ...layout, sections: [...layout.sections, { id, title: trimmed, items: [] }] };
}

export function renameSection(layout: RailLayout, sectionId: string, title: string): RailLayout {
  const trimmed = title.trim();
  if (!trimmed) return layout;
  return {
    ...layout,
    sections: layout.sections.map((section) => (section.id === sectionId ? { ...section, title: trimmed } : section)),
  };
}

export function moveSection(layout: RailLayout, sectionId: string, toIndex: number): RailLayout {
  const from = layout.sections.findIndex((section) => section.id === sectionId);
  if (from < 0) return layout;
  const clamped = Math.max(0, Math.min(layout.sections.length - 1, toIndex));
  if (from === clamped) return layout;
  const sections = [...layout.sections];
  const [moved] = sections.splice(from, 1);
  sections.splice(clamped, 0, moved);
  return { ...layout, sections };
}

/** Removes a section, moving its items into the neighboring section so no rail item is ever lost. */
export function deleteSection(layout: RailLayout, sectionId: string): RailLayout {
  if (layout.sections.length <= 1) return layout;
  const index = layout.sections.findIndex((section) => section.id === sectionId);
  if (index < 0) return layout;
  const removed = layout.sections[index];
  const remaining = layout.sections.filter((section) => section.id !== sectionId);
  const receiverIndex = Math.max(0, index - 1);
  const sections = remaining.map((section, at) =>
    at === receiverIndex ? { ...section, items: [...section.items, ...removed.items] } : section,
  );
  return { ...layout, sections };
}

export function setHidden(layout: RailLayout, id: RailItem, hidden: boolean): RailLayout {
  const without = layout.hidden.filter((other) => other !== id);
  return { ...layout, hidden: hidden ? [...without, id] : without };
}

export const isDefaultRail = (layout: RailLayout) =>
  JSON.stringify(sanitizeRail(layout)) === JSON.stringify(DEFAULT_RAIL);
