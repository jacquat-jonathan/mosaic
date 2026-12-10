// Editors that hold typing not yet reported to the store: a large note reports a short pause after
// typing stops. A change on disk flushes them first, so that typing counts as an unsaved edit and
// isn't replaced by the disk's version.

export const pendingEditorReports = new Set<() => void>();

/** Reports every editor's pending typing to the store now. */
export function flushPendingEdits() {
  for (const report of [...pendingEditorReports]) report();
}
