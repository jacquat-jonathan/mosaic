// The mock's planner to-do and to-do section commands.

import type { PlannerTodo, PlannerTodoSection } from "../../types";
import type { commands } from "../../bindings";
import { M } from "../state";
import { cmds } from "../registry";
import { err, checkGeneration } from "../files";
import { plannerNow, nextPlannerId, plannerChanged, mockTaskHidden, mockRemindAt, plannerConflict } from "../planner";

export const todosCommands = {
  plannerSetTodoReminder: async (id, expectedRevision, remindAt, generation) => {
    checkGeneration(generation);
    const remind_at = mockRemindAt(remindAt);
    const todo = M.plannerTodos.find((item) => item.id === id);
    if (!todo) throw err("not_found", "Planner to-do not found");
    plannerConflict(todo, expectedRevision);
    todo.remind_at = remind_at;
    todo.revision++;
    todo.updated_at = plannerNow();
    plannerChanged([todo.id]);
    return { ...todo };
  },
  plannerTodos: async (generation) => {
    checkGeneration(generation);
    return [...M.plannerTodos]
      .sort((x, y) => x.position - y.position || x.created_at.localeCompare(y.created_at))
      .map((todo) => ({ ...todo }));
  },
  plannerCreateTodo: async (input, generation) => {
    checkGeneration(generation);
    const title = input.title?.trim() ?? "",
      taskId = input.task_id ?? null;
    if (taskId && title) throw err("invalid", "A to-do has either its own text or a task, not both");
    if (!taskId && !title) throw err("invalid", "To-do title cannot be empty");
    if (taskId) {
      if (!M.plannerTasks.some((task) => task.id === taskId)) throw err("not_found", "Planner task not found");
      if (mockTaskHidden(taskId))
        throw err("invalid", "Cannot add an archived or deleted task to the to-do list; restore it first");
      if (M.plannerTodos.some((todo) => todo.task_id === taskId))
        throw err("invalid", "This task is already in the to-do list");
    }
    const sectionId = input.section_id ?? null;
    if (sectionId && !M.plannerTodoSections.some((section) => section.id === sectionId))
      throw err("not_found", `planner todo_section/${sectionId}`);
    const at = plannerNow(),
      todo: PlannerTodo = {
        id: nextPlannerId("todo"),
        title,
        task_id: taskId,
        position: Math.max(0, ...M.plannerTodos.map((item) => item.position)) + 1024,
        revision: 1,
        created_at: at,
        updated_at: at,
        completed_at: null,
        remind_at: null,
        section_id: sectionId,
      };
    M.plannerTodos.push(todo);
    plannerChanged([todo.id]);
    return { ...todo };
  },
  plannerUpdateTodo: async (id, input, generation) => {
    checkGeneration(generation);
    const todo = M.plannerTodos.find((item) => item.id === id);
    if (!todo) throw err("not_found", "Planner to-do not found");
    plannerConflict(todo, input.expected_revision);
    if (typeof input.title === "string") {
      if (todo.task_id) throw err("invalid", "A task's to-do shows the task's title; rename the task instead");
      if (!input.title.trim()) throw err("invalid", "To-do title cannot be empty");
      todo.title = input.title.trim();
    }
    const at = plannerNow();
    if (input.done === true) todo.completed_at ??= at;
    if (input.done === false) todo.completed_at = null;
    todo.revision++;
    todo.updated_at = at;
    plannerChanged([todo.id]);
    return { ...todo };
  },
  plannerMoveTodo: async (id, expectedRevision, beforeId, sectionId, generation) => {
    checkGeneration(generation);
    const todo = M.plannerTodos.find((item) => item.id === id);
    if (!todo) throw err("not_found", "Planner to-do not found");
    plannerConflict(todo, expectedRevision);
    if (sectionId && !M.plannerTodoSections.some((section) => section.id === sectionId))
      throw err("not_found", `planner todo_section/${sectionId}`);
    const sectionChanged = todo.section_id !== sectionId;
    const sorted = await cmds().plannerTodos(generation),
      from = sorted.findIndex((item) => item.id === id);
    // Like core: moving a to-do before itself in its own section changes nothing.
    if (beforeId === id && !sectionChanged) return sorted;
    const list = sorted.filter((item) => item.id !== id),
      index = beforeId === null ? list.length : beforeId === id ? from : list.findIndex((item) => item.id === beforeId);
    if (index < 0) throw err("not_found", "Planner to-do not found");
    todo.section_id = sectionId;
    list.splice(Math.min(index, list.length), 0, todo);
    const at = plannerNow();
    list.forEach((item, pos) => {
      const stored = M.plannerTodos.find((entry) => entry.id === item.id)!;
      const nextPos = (pos + 1) * 1024;
      if (stored.position !== nextPos || (stored.id === id && sectionChanged)) {
        stored.position = nextPos;
        stored.revision++;
        stored.updated_at = at;
      }
    });
    plannerChanged([id]);
    return cmds().plannerTodos(generation);
  },
  plannerTodoSections: async (generation) => {
    checkGeneration(generation);
    return [...M.plannerTodoSections]
      .sort((x, y) => x.position - y.position || x.created_at.localeCompare(y.created_at))
      .map((section) => ({ ...section }));
  },
  plannerCreateTodoSection: async (title, generation) => {
    checkGeneration(generation);
    const trimmed = title.trim();
    if (!trimmed) throw err("invalid", "To-do section title cannot be empty");
    const at = plannerNow(),
      section: PlannerTodoSection = {
        id: nextPlannerId("todo_section"),
        title: trimmed,
        position: Math.max(0, ...M.plannerTodoSections.map((item) => item.position)) + 1024,
        revision: 1,
        created_at: at,
        updated_at: at,
      };
    M.plannerTodoSections.push(section);
    plannerChanged([section.id]);
    return { ...section };
  },
  plannerUpdateTodoSection: async (id, expectedRevision, title, generation) => {
    checkGeneration(generation);
    // Like core: the title is checked before the section and its revision.
    const trimmed = title.trim();
    if (!trimmed) throw err("invalid", "To-do section title cannot be empty");
    const section = M.plannerTodoSections.find((item) => item.id === id);
    if (!section) throw err("not_found", `planner todo_section/${id}`);
    plannerConflict(section, expectedRevision);
    section.title = trimmed;
    section.revision++;
    section.updated_at = plannerNow();
    plannerChanged([id]);
    return { ...section };
  },
  plannerMoveTodoSection: async (id, expectedRevision, beforeId, generation) => {
    checkGeneration(generation);
    const section = M.plannerTodoSections.find((item) => item.id === id);
    if (!section) throw err("not_found", `planner todo_section/${id}`);
    plannerConflict(section, expectedRevision);
    if (beforeId === id) return cmds().plannerTodoSections(generation);
    const list = (await cmds().plannerTodoSections(generation)).filter((item) => item.id !== id),
      index = beforeId === null ? list.length : list.findIndex((item) => item.id === beforeId);
    if (index < 0) throw err("not_found", `planner todo_section/${beforeId}`);
    list.splice(index, 0, section);
    const at = plannerNow();
    list.forEach((item, pos) => {
      const stored = M.plannerTodoSections.find((entry) => entry.id === item.id)!;
      const nextPos = (pos + 1) * 1024;
      if (stored.position !== nextPos) {
        stored.position = nextPos;
        stored.revision++;
        stored.updated_at = at;
      }
    });
    plannerChanged([id]);
    return cmds().plannerTodoSections(generation);
  },
  plannerDeleteTodoSection: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const index = M.plannerTodoSections.findIndex((item) => item.id === id);
    if (index < 0) throw err("not_found", `planner todo_section/${id}`);
    plannerConflict(M.plannerTodoSections[index], expectedRevision);
    const at = plannerNow();
    for (const todo of M.plannerTodos) {
      if (todo.section_id === id) {
        todo.section_id = null;
        todo.revision++;
        todo.updated_at = at;
      }
    }
    M.plannerTodoSections.splice(index, 1);
    plannerChanged([id]);
    return null;
  },
  plannerDeleteTodo: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const index = M.plannerTodos.findIndex((item) => item.id === id);
    if (index < 0) throw err("not_found", "Planner to-do not found");
    plannerConflict(M.plannerTodos[index], expectedRevision);
    M.plannerTodos.splice(index, 1);
    plannerChanged([id]);
    return null;
  },
  plannerClearCompletedTodos: async (generation) => {
    checkGeneration(generation);
    const before = M.plannerTodos.length;
    for (let index = M.plannerTodos.length - 1; index >= 0; index--)
      if (M.plannerTodos[index].completed_at) M.plannerTodos.splice(index, 1);
    if (before !== M.plannerTodos.length) plannerChanged([]);
    return before - M.plannerTodos.length;
  },
} satisfies Partial<typeof commands>;
