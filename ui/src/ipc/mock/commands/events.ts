// The mock's planner event, calendar, iCal, export and backup commands, and calendar subscriptions.

import type {
  CalendarSubscription,
  CreatePlannerEvent,
  IcalImportPreview,
  PlannerEvent,
  UpdatePlannerEvent,
} from "../../types";
import type { commands } from "../../bindings";
import { M } from "../state";
import { err, checkGeneration } from "../files";
import { mockInvoke } from "../invoke";
import { mockSyncEditable, mockSyncEdited } from "../calendarSync";
import {
  plannerNow,
  nextPlannerId,
  plannerChanged,
  plannerRecord,
  plannerTaskCopy,
  mockRange,
  plannerConflict,
  isoDay,
  plusDays,
  mockEventOccurrences,
  mockIcalPreview,
  mockOverlayRange,
  eventFields,
  mockFindOccurrence,
  mockRetireReplacements,
  mockCut,
  mockCarryExceptions,
} from "../planner";

/** Rewrites an event with `input` as `planner_update_event` does, without announcing it. */
export function mockUpdateEvent(event: PlannerEvent, input: UpdatePlannerEvent) {
  // In the core's order: the input, the revision, then whether a synced event may be changed.
  if (!input.title.trim()) throw err("invalid", "Event title cannot be empty");
  const range = mockRange(input.all_day, input.start_value, input.end_value, input.timezone, true);
  plannerConflict(event, input.expected_revision);
  const times =
    event.all_day !== input.all_day ||
    event.start_value !== range.start_value ||
    event.end_value !== range.end_value ||
    event.timezone !== range.timezone ||
    (event.recurrence_rule ?? null) !== (input.recurrence_rule ?? null);
  mockSyncEditable(event.id, times);
  mockSyncEdited(event.id);
  Object.assign(event, structuredClone(input), range, {
    title: input.title.trim(),
    revision: event.revision + 1,
    updated_at: plannerNow(),
  });
  plannerRecord("event", event.id, "updated", "Updated event");
}

export const eventsCommands = {
  plannerCalendarRange: async (from, to, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { from, to };
    {
      const from = String(a.from),
        to = String(a.to),
        roots = M.plannerEvents.filter((event) => !event.series_id && !event.archived_at && !event.trashed_at),
        events = roots.flatMap((event) => mockEventOccurrences(event, from, to));
      const sessions = M.plannerWorkSessions
        .filter(
          (session) =>
            session.state === "planned" && isoDay(session.start_value) <= to && isoDay(session.end_value) >= from,
        )
        .flatMap((session) => {
          const task = M.plannerTasks.find((item) => item.id === session.task_id);
          if (!task || task.archived_at || task.trashed_at) return [];
          return [
            {
              session: { ...session },
              task_title: task.title,
              task_status: task.status,
              epic_id: task.epic_id,
              color: M.plannerEpics.find((epic) => epic.id === task.epic_id)?.color ?? null,
            },
          ];
        });
      const due_markers = M.plannerTasks
        .filter(
          (task) =>
            task.due_date && task.due_date >= from && task.due_date <= to && !task.archived_at && !task.trashed_at,
        )
        .map((task) => ({
          task_id: task.id,
          title: task.title,
          date: task.due_date!,
          status: task.status,
          epic_id: task.epic_id,
          color: M.plannerEpics.find((epic) => epic.id === task.epic_id)?.color ?? null,
        }));
      const unscheduled_tasks = M.plannerTasks
        .filter((task) => task.status !== "done" && !task.archived_at && !task.trashed_at)
        .map(plannerTaskCopy);
      const workload = [];
      for (let day = from; day <= to; day = plusDays(day, 1)) {
        let minutes = 0;
        for (const item of sessions)
          if (isoDay(item.session.start_value) === day)
            minutes += item.session.all_day
              ? (M.plannerTasks.find((task) => task.id === item.session.task_id)?.estimate_minutes ?? 60)
              : Math.max(0, (Date.parse(item.session.end_value) - Date.parse(item.session.start_value)) / 60000);
        workload.push({ date: day, minutes });
      }
      return { from, to, events, work_sessions: sessions, due_markers, unscheduled_tasks, workload };
    }
  },
  plannerEvents: async (includeArchived, includeTrashed, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { includeArchived, includeTrashed };
    return (
      M.plannerEvents
        .filter(
          (event) =>
            !event.series_id &&
            (a.includeArchived || !event.archived_at || event.trashed_at) &&
            (a.includeTrashed || !event.trashed_at),
        )
        // Like core: by start, then id.
        .sort((x, y) =>
          x.start_value < y.start_value
            ? -1
            : x.start_value > y.start_value
              ? 1
              : x.id < y.id
                ? -1
                : x.id > y.id
                  ? 1
                  : 0,
        )
        .map((event) => structuredClone(event))
    );
  },
  plannerCreateEvent: async (input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { input };
    {
      const input = a.input as CreatePlannerEvent,
        title = input.title.trim();
      if (!title) throw err("invalid", "Event title cannot be empty");
      const at = plannerNow(),
        event: PlannerEvent = {
          ...eventFields(structuredClone(input)),
          id: nextPlannerId("event"),
          series_id: null,
          title,
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
      M.plannerEvents.push(event);
      plannerRecord("event", event.id, "created", "Created event");
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerUpdateEvent: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const event = M.plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      mockUpdateEvent(event, a.input as UpdatePlannerEvent);
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerArchiveEvent: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_archive_event";
    {
      const event = M.plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      if (event.series_id)
        throw err("invalid", "this is one occurrence of a series: cancel or edit it through the series");
      // Like core: archiving only hides an event in Mosaic; Trash deletes it, also in a synced
      // calendar, so only Trash and the way back out of it ask whether the event may be changed.
      if (cmd === "planner_trash_event" || (cmd === "planner_restore_event" && event.trashed_at))
        mockSyncEditable(event.id);
      const at = plannerNow();
      if (cmd === "planner_archive_event") event.archived_at ??= at;
      else if (cmd === "planner_restore_event") {
        event.archived_at = null;
        event.trashed_at = null;
      } else {
        if (!event.archived_at) throw err("invalid", "Archive an event before moving it to Trash");
        event.trashed_at = at;
      }
      mockSyncEdited(event.id);
      event.revision++;
      event.updated_at = at;
      plannerRecord(
        "event",
        event.id,
        cmd === "planner_archive_event" ? "archived" : cmd === "planner_restore_event" ? "restored" : "trashed",
        cmd === "planner_archive_event"
          ? "Archived event"
          : cmd === "planner_restore_event"
            ? "Restored event"
            : "Trashed event",
      );
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerRestoreEvent: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_restore_event";
    {
      const event = M.plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      if (event.series_id)
        throw err("invalid", "this is one occurrence of a series: cancel or edit it through the series");
      // Like core: archiving only hides an event in Mosaic; Trash deletes it, also in a synced
      // calendar, so only Trash and the way back out of it ask whether the event may be changed.
      if (cmd === "planner_trash_event" || (cmd === "planner_restore_event" && event.trashed_at))
        mockSyncEditable(event.id);
      const at = plannerNow();
      if (cmd === "planner_archive_event") event.archived_at ??= at;
      else if (cmd === "planner_restore_event") {
        event.archived_at = null;
        event.trashed_at = null;
      } else {
        if (!event.archived_at) throw err("invalid", "Archive an event before moving it to Trash");
        event.trashed_at = at;
      }
      mockSyncEdited(event.id);
      event.revision++;
      event.updated_at = at;
      plannerRecord(
        "event",
        event.id,
        cmd === "planner_archive_event" ? "archived" : cmd === "planner_restore_event" ? "restored" : "trashed",
        cmd === "planner_archive_event"
          ? "Archived event"
          : cmd === "planner_restore_event"
            ? "Restored event"
            : "Trashed event",
      );
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerTrashEvent: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_trash_event";
    {
      const event = M.plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      if (event.series_id)
        throw err("invalid", "this is one occurrence of a series: cancel or edit it through the series");
      // Like core: archiving only hides an event in Mosaic; Trash deletes it, also in a synced
      // calendar, so only Trash and the way back out of it ask whether the event may be changed.
      if (cmd === "planner_trash_event" || (cmd === "planner_restore_event" && event.trashed_at))
        mockSyncEditable(event.id);
      const at = plannerNow();
      if (cmd === "planner_archive_event") event.archived_at ??= at;
      else if (cmd === "planner_restore_event") {
        event.archived_at = null;
        event.trashed_at = null;
      } else {
        if (!event.archived_at) throw err("invalid", "Archive an event before moving it to Trash");
        event.trashed_at = at;
      }
      mockSyncEdited(event.id);
      event.revision++;
      event.updated_at = at;
      plannerRecord(
        "event",
        event.id,
        cmd === "planner_archive_event" ? "archived" : cmd === "planner_restore_event" ? "restored" : "trashed",
        cmd === "planner_archive_event"
          ? "Archived event"
          : cmd === "planner_restore_event"
            ? "Restored event"
            : "Trashed event",
      );
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerCancelEventOccurrence: async (seriesId, expectedRevision, occurrenceKey, scope, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { seriesId, expectedRevision, occurrenceKey };
    {
      const event = M.plannerEvents.find((item) => item.id === a.seriesId);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      // "This and following" changes the rule: refused also where only the times are fixed.
      mockSyncEditable(event.id, scope === "following");
      if (scope === "following") {
        // Like core's cancel_event_following: the series ends before that occurrence, or is
        // archived when nothing of it shows before.
        const cut = mockCut(event, String(a.occurrenceKey)),
          at = plannerNow();
        if (cut.whole) event.archived_at ??= at;
        else {
          for (const exception of cut.exceptions)
            if (exception.day >= cut.day) M.plannerEventExceptions.delete(exception.id);
          mockRetireReplacements(event.id, at);
          event.recurrence_rule = cut.truncatedRule();
        }
        event.revision++;
        event.updated_at = at;
        plannerRecord(
          "event",
          event.id,
          cut.whole ? "archived" : "following-cancelled",
          cut.whole ? "Archived event" : `Cancelled occurrence ${cut.day} and every later one`,
        );
        mockSyncEdited(event.id);
        plannerChanged([event.id]);
        return structuredClone(event);
      }
      if (!event.recurrence_rule || !mockFindOccurrence(event, String(a.occurrenceKey)))
        throw err("invalid", "the requested occurrence does not belong to this series");
      const at = plannerNow();
      M.plannerEventExceptions.set(`${event.id}:${a.occurrenceKey}`, { action: "cancelled", replacement: null });
      mockRetireReplacements(event.id, at);
      event.revision++;
      event.updated_at = at;
      mockSyncEdited(event.id);
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerReplaceEventOccurrence: async (seriesId, expectedRevision, occurrenceKey, input, scope, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { seriesId, expectedRevision, occurrenceKey, input };
    {
      const event = M.plannerEvents.find((item) => item.id === a.seriesId);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      // "This and following" changes the rule: refused also where only the times are fixed.
      mockSyncEditable(event.id, scope === "following");
      if (scope === "following") {
        // Like core's replace_event_following: the series keeps its earlier occurrences and the
        // input continues as a new event, or rewrites the series when nothing of it shows before.
        const cut = mockCut(event, String(a.occurrenceKey)),
          input = a.input as CreatePlannerEvent,
          title = input.title.trim(),
          recurrence_rule = cut.continuedRule(input.recurrence_rule ?? null);
        if (!title) throw err("invalid", "Event title cannot be empty");
        const fields = { ...eventFields(structuredClone(input)), title, recurrence_rule },
          at = plannerNow();
        if (cut.whole) {
          // The series now starts at the chosen occurrence: its exceptions follow the same rule
          // as when a new series does.
          const before = structuredClone(event);
          Object.assign(event, fields, { revision: event.revision + 1, updated_at: at });
          mockCarryExceptions(before, cut, event, at);
          plannerRecord("event", event.id, "updated", "Updated event");
          mockSyncEdited(event.id);
          plannerChanged([event.id]);
          return structuredClone(event);
        }
        const continued: PlannerEvent = {
          ...fields,
          id: nextPlannerId("event"),
          series_id: null,
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
        M.plannerEvents.push(continued);
        mockCarryExceptions(event, cut, continued, at);
        Object.assign(event, { recurrence_rule: cut.truncatedRule(), revision: event.revision + 1, updated_at: at });
        plannerRecord(
          "event",
          event.id,
          "following-replaced",
          `Edited occurrence ${cut.day} and every later one, which continue as event ${continued.id}`,
        );
        mockSyncEdited(event.id);
        plannerChanged([event.id, continued.id]);
        return structuredClone(continued);
      }
      if (!event.recurrence_rule || !mockFindOccurrence(event, String(a.occurrenceKey)))
        throw err("invalid", "the requested occurrence does not belong to this series");
      const input = a.input as CreatePlannerEvent,
        title = input.title.trim();
      if (!title) throw err("invalid", "Event title cannot be empty");
      const fields = { ...eventFields(structuredClone(input)), title, series_id: event.id, recurrence_rule: null },
        at = plannerNow(),
        key = `${event.id}:${a.occurrenceKey}`,
        previous = M.plannerEvents.find(
          (item) => item.id === M.plannerEventExceptions.get(key)?.replacement && item.series_id === event.id,
        );
      // Like core: replacing an occurrence again rewrites its replacement instead of adding one.
      let replacement: PlannerEvent;
      if (previous) {
        replacement = Object.assign(previous, fields, {
          archived_at: null,
          trashed_at: null,
          revision: previous.revision + 1,
          updated_at: at,
        });
      } else {
        replacement = {
          ...fields,
          id: nextPlannerId("event"),
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
        M.plannerEvents.push(replacement);
      }
      M.plannerEventExceptions.set(key, { action: "replaced", replacement: replacement.id });
      mockRetireReplacements(event.id, at);
      event.revision++;
      event.updated_at = at;
      mockSyncEdited(event.id);
      plannerChanged([event.id, replacement.id]);
      return structuredClone(replacement);
    }
  },
  plannerIcalPreview: async (sourceKind, content, fallbackTimezone, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { sourceKind, content, fallbackTimezone };
    return mockIcalPreview(String(a.content), String(a.sourceKind));
  },
  plannerIcalImport: async (preview, selectedKeys, allowDuplicates, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { preview, selectedKeys, allowDuplicates };
    {
      const preview = a.preview as IcalImportPreview,
        selected = new Set(a.selectedKeys as string[]),
        known = new Set(preview.candidates.map((item) => item.key));
      for (const key of selected)
        if (!known.has(key)) throw err("invalid", "iCalendar selection contains an unknown event");
      const imported_event_ids: string[] = [],
        skipped_duplicates: string[] = [];
      for (const candidate of preview.candidates.filter((item) => selected.has(item.key))) {
        const fingerprint = `${preview.source_kind}:${candidate.key}`;
        if (M.importedIcal.has(fingerprint) && !a.allowDuplicates) {
          skipped_duplicates.push(candidate.key);
          continue;
        }
        const at = plannerNow(),
          event: PlannerEvent = {
            ...eventFields(structuredClone(candidate.event)),
            id: nextPlannerId("event"),
            series_id: null,
            revision: 1,
            created_at: at,
            updated_at: at,
            archived_at: null,
            trashed_at: null,
          };
        M.plannerEvents.push(event);
        M.importedIcal.add(fingerprint);
        imported_event_ids.push(event.id);
      }
      if (imported_event_ids.length) plannerChanged(imported_event_ids);
      return { planner_revision: M.plannerRevision, imported_event_ids, skipped_duplicates };
    }
  },
  plannerIcalExport: async (generation) => {
    checkGeneration(generation);
    return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Mosaic//Planner//EN\r\n${M.plannerEvents
      .filter((item) => !item.series_id && !item.archived_at && !item.trashed_at)
      .map(
        (item) =>
          `BEGIN:VEVENT\r\nUID:mosaic-${item.id}@local\r\nSUMMARY:${item.title}\r\nDTSTART${item.all_day ? ";VALUE=DATE" : ""}:${item.all_day ? item.start_value.replaceAll("-", "") : item.start_value.replaceAll(/[-:]/g, "").replace(".000", "")}\r\nDTEND${item.all_day ? ";VALUE=DATE" : ""}:${item.all_day ? item.end_value.replaceAll("-", "") : item.end_value.replaceAll(/[-:]/g, "").replace(".000", "")}\r\nEND:VEVENT\r\n`,
      )
      .join("")}END:VCALENDAR\r\n`;
  },
  plannerIcalExportFile: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    return String(a.path);
  },
  plannerExport: async (format, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { format };
    if (a.format === "json")
      return `${JSON.stringify(
        {
          format_version: 2,
          exported_at: plannerNow(),
          summary: await mockInvoke("planner_summary", {}),
          epics: M.plannerEpics,
          tasks: M.plannerTasks,
          work_sessions: M.plannerWorkSessions,
          events: M.plannerEvents,
          event_exceptions: [...M.plannerEventExceptions].map(([key, exception]) => ({
            series_id: key.slice(0, key.indexOf(":")),
            occurrence_key: key.slice(key.indexOf(":") + 1),
            action: exception.action,
            replacement_event_id: exception.replacement,
          })),
          todos: M.plannerTodos,
          todo_sections: M.plannerTodoSections,
          activity: M.plannerActivities,
        },
        null,
        2,
      )}\n`;
    if (a.format === "csv")
      return (
        "entity_type,id,parent_id,epic_id,status,title,start,end,due_date,estimate_minutes,archived_at,trashed_at,remind_at\r\n" +
        M.plannerTasks
          .map(
            (item) =>
              `"task","${item.id}","${item.parent_id ?? ""}","${item.epic_id ?? ""}","${item.status}","${(/^[=+\-@\t\r]/.test(item.title) ? `'${item.title}` : item.title).replaceAll('"', '""')}","","","${item.due_date ?? ""}","${item.estimate_minutes ?? ""}","${item.archived_at ?? ""}","${item.trashed_at ?? ""}","${item.remind_at ?? ""}"`,
          )
          .join("\r\n") +
        "\r\n"
      );
    throw err("invalid", "planner export must be JSON or CSV");
  },
  plannerExportFile: async (format, path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { format, path };
    return String(a.path);
  },
  plannerRestoreBackup: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    return `${String(a.path)}/.mosaic/planner.sqlite3`;
  },
  calendarSubscriptions: async () => {
    return structuredClone(M.mockCalendarSubscriptions);
  },
  addCalendarSubscription: async (name, url, color, refreshMinutes) => {
    const a: Record<string, unknown> = { name, url, color, refreshMinutes };
    {
      const name = String(a.name).trim(),
        url = String(a.url);
      if (!name || !/^https?:\/\/|^webcal:\/\//i.test(url))
        throw err("invalid", "subscription name and HTTPS or webcal URL are required");
      const item: CalendarSubscription = {
        id: nextPlannerId("subscription"),
        name,
        color: String(a.color),
        source_color: null,
        visible: true,
        refresh_minutes: Number(a.refreshMinutes),
        last_success: new Date().toISOString(),
        last_error: null,
        has_cache: true,
      };
      M.mockCalendarSubscriptions.push(item);
      return structuredClone(item);
    }
  },
  updateCalendarSubscription: async (id, name, color, visible, refreshMinutes, url) => {
    const a: Record<string, unknown> = { id, name, color, visible, refreshMinutes, url };
    {
      const item = M.mockCalendarSubscriptions.find((value) => value.id === a.id);
      if (!item) throw err("not_found", "Calendar subscription not found");
      if (
        !String(name).trim() ||
        Number(refreshMinutes) < 5 ||
        (url?.trim() && !/^(https|webcal):\/\//i.test(url.trim()))
      )
        throw err("invalid", "Invalid calendar subscription settings");
      Object.assign(item, {
        name: String(a.name),
        color: String(a.color),
        visible: Boolean(a.visible),
        refresh_minutes: Number(a.refreshMinutes),
      });
      if (url?.trim()) Object.assign(item, { has_cache: false, last_success: null, last_error: null });
      return structuredClone(item);
    }
  },
  removeCalendarSubscription: async (id) => {
    const a: Record<string, unknown> = { id };
    {
      const index = M.mockCalendarSubscriptions.findIndex((value) => value.id === a.id);
      if (index < 0) throw err("not_found", "Calendar subscription not found");
      M.mockCalendarSubscriptions.splice(index, 1);
      return null;
    }
  },
  refreshCalendarSubscriptions: async (_force) => {
    for (const item of M.mockCalendarSubscriptions) {
      item.last_success = new Date().toISOString();
      item.last_error = null;
    }
    return structuredClone(M.mockCalendarSubscriptions);
  },
  calendarOverlayRange: async (from, to, timezone) => {
    const a: Record<string, unknown> = { from, to, timezone };
    return {
      subscriptions: structuredClone(M.mockCalendarSubscriptions),
      occurrences: mockOverlayRange(String(a.from), String(a.to)),
    };
  },
} satisfies Partial<typeof commands>;
