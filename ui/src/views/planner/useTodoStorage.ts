import { useEffect, useState } from "react";
import { vaultStorageKey } from "../../state/vaultStorage";

const doneOpenKey = (root: string) => vaultStorageKey("todo-done-open", root);
const collapsedSectionsKey = (root: string) => vaultStorageKey("todo-sections-collapsed", root);

function readCollapsed(root: string): Set<string> {
  try {
    const raw = localStorage.getItem(collapsedSectionsKey(root));
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * The To-do view's remembered layout for the vault at `root`: which sections are collapsed and
 * whether Done is open. Each change is written where it is made: the collapsed list inside the
 * state update, the Done toggle right after it.
 */
export function useTodoStorage(root: string) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsed(root)),
    [doneOpen, setDoneOpen] = useState(() => localStorage.getItem(doneOpenKey(root)) !== "false");

  useEffect(() => {
    setCollapsed(readCollapsed(root));
  }, [root]);

  const toggleSectionCollapsed = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(collapsedSectionsKey(root), JSON.stringify([...next]));
      } catch {
        /* Only for this session. */
      }
      return next;
    });
  };

  const toggleDone = () => {
    const next = !doneOpen;
    setDoneOpen(next);
    try {
      localStorage.setItem(doneOpenKey(root), String(next));
    } catch {
      /* Only for this session. */
    }
  };

  return { collapsed, toggleSectionCollapsed, doneOpen, toggleDone };
}
