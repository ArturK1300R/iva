import { defineTool } from "eve/tools";
import { z } from "zod";
import { join } from "node:path";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "../lib/json-store.js";
import { dataDir } from "../lib/data-dir.js";
import {
  closeTask,
  createTask,
  deleteTask,
  listActiveTasks,
  listCompletedTasks,
  localPriority,
  type LocalPriority as Priority,
  type TodoistTask,
  updateTask,
} from "../lib/todoist.js";

const DATA_DIR = dataDir();
const FILE = join(DATA_DIR, "tasks.json");
const LOCK = `${FILE}.lock`;
const COMPLETED_LOOKBACK_DAYS = 90;

interface Task {
  id: number;
  text: string;
  priority: Priority;
  due: string | null;
  done: boolean;
  createdAt: string;
  todoistId?: string;
  completedAt?: string | null;
}

const load = () => loadJsonStrict<Task[]>(FILE, []);
const save = (tasks: Task[]) => saveJsonAtomic(FILE, tasks);
const todoistEnabled = () => Boolean(process.env.TODOIST_API_TOKEN?.trim());

export default defineTool({
  description:
    "Управление задачами пользователя. При настроенном TODOIST_API_TOKEN источником истины является Todoist: " +
    "add создаёт задачу в Todoist, list показывает актуальные задачи Todoist, update меняет текст/срок/приоритет, " +
    "done закрывает, remove удаляет. " +
    "Без токена используется локальный JSON-список.",
  inputSchema: z.object({
    action: z.enum(["add", "list", "update", "done", "remove"]),
    text: z
      .string()
      .min(1)
      .optional()
      .describe("Текст задачи (для add/update)"),
    id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("ID задачи Ивы (для done/remove)"),
    priority: z
      .enum(["low", "med", "high"])
      .optional()
      .describe("Приоритет (для add/update)"),
    due: z
      .string()
      .optional()
      .describe("Срок в свободной форме или ISO-дата (для add/update)"),
    clearDue: z.boolean().optional().describe("Удалить срок (для update)"),
    includeDone: z
      .boolean()
      .optional()
      .describe("Показать и выполненные задачи за последние 90 дней"),
  }),
  async execute({ action, text, id, priority, due, clearDue, includeDone }) {
    let lockToken: string | null = null;
    try {
      // Todoist-list тоже обновляет локальное отображение ID, поэтому все действия под одним локом.
      lockToken = await acquireLock(LOCK);
      return await run({
        action,
        text,
        id,
        priority,
        due,
        clearDue,
        includeDone,
      });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    } finally {
      if (lockToken !== null) releaseLock(LOCK, lockToken);
    }
  },
});

type Args = {
  action: "add" | "list" | "update" | "done" | "remove";
  text?: string;
  id?: number;
  priority?: Priority;
  due?: string;
  clearDue?: boolean;
  includeDone?: boolean;
};

async function run(args: Args) {
  if (todoistEnabled()) return runTodoist(args);
  return runLocal(args);
}

async function runTodoist({
  action,
  text,
  id,
  priority,
  due,
  clearDue,
  includeDone,
}: Args) {
  let tasks = await load();

  switch (action) {
    case "add": {
      if (!text) return { ok: false, error: "Для add нужен text" };
      const created = await createTask({
        content: text,
        priority: priority ?? "med",
        dueString: due ?? null,
      });
      const task = mapTodoist(created, allocateId(tasks));
      tasks.push(task);
      await save(tasks);
      return {
        ok: true,
        source: "todoist",
        added: task,
        total: tasks.filter((t) => !t.done).length,
      };
    }
    case "list": {
      tasks = await syncFromTodoist(tasks, Boolean(includeDone));
      await save(tasks);
      const items = includeDone ? tasks : tasks.filter((task) => !task.done);
      return {
        ok: true,
        source: "todoist",
        count: items.length,
        tasks: sortTasks(items),
      };
    }
    case "update": {
      if (!id) return { ok: false, error: "Для update нужен id" };
      if (
        text === undefined &&
        priority === undefined &&
        due === undefined &&
        !clearDue
      ) {
        return {
          ok: false,
          error: "Для update укажи text, priority, due или clearDue",
        };
      }
      tasks = await syncFromTodoist(tasks, false);
      const task = tasks.find((item) => item.id === id);
      if (!task?.todoistId)
        return { ok: false, error: `Задача ${id} не найдена в Todoist` };
      const updated = await updateTask(task.todoistId, {
        content: text,
        priority,
        dueString: clearDue ? null : due,
      });
      Object.assign(task, mapTodoist(updated, task.id));
      await save(tasks);
      return { ok: true, source: "todoist", updated: task };
    }
    case "done": {
      if (!id) return { ok: false, error: "Для done нужен id" };
      tasks = await syncFromTodoist(tasks, false);
      const task = tasks.find((item) => item.id === id);
      if (!task?.todoistId)
        return { ok: false, error: `Задача ${id} не найдена в Todoist` };
      await closeTask(task.todoistId);
      task.done = true;
      task.completedAt = new Date().toISOString();
      await save(tasks);
      return { ok: true, source: "todoist", done: task };
    }
    case "remove": {
      if (!id) return { ok: false, error: "Для remove нужен id" };
      tasks = await syncFromTodoist(tasks, false);
      const index = tasks.findIndex((item) => item.id === id);
      const task = tasks[index];
      if (!task?.todoistId)
        return { ok: false, error: `Задача ${id} не найдена в Todoist` };
      await deleteTask(task.todoistId);
      const [removed] = tasks.splice(index, 1);
      await save(tasks);
      return {
        ok: true,
        source: "todoist",
        removed,
        total: tasks.filter((item) => !item.done).length,
      };
    }
  }
}

async function syncFromTodoist(
  local: Task[],
  includeDone: boolean,
): Promise<Task[]> {
  const active = await listActiveTasks();
  const activeIds = new Set(active.map((task) => task.id));
  const byTodoistId = new Map(
    local
      .filter((task) => task.todoistId)
      .map((task) => [task.todoistId!, task]),
  );
  let nextId = allocateId(local);

  for (const remote of active) {
    const current = byTodoistId.get(remote.id);
    if (current) Object.assign(current, mapTodoist(remote, current.id));
    else {
      const mapped = mapTodoist(remote, nextId++);
      local.push(mapped);
      byTodoistId.set(remote.id, mapped);
    }
  }

  // Если активная задача исчезла из Todoist, считаем её закрытой. Удалённые задачи будут
  // удалены ниже, если Todoist вернёт tombstone; обычный REST список их не возвращает.
  for (const task of local) {
    if (task.todoistId && !task.done && !activeIds.has(task.todoistId))
      task.done = true;
  }

  if (includeDone) {
    const until = new Date();
    const since = new Date(
      until.getTime() - COMPLETED_LOOKBACK_DAYS * 86_400_000,
    );
    const completed = await listCompletedTasks(
      since.toISOString(),
      until.toISOString(),
    );
    const completedIds = new Set(completed.map((task) => task.id));
    for (const remote of completed) {
      const current = byTodoistId.get(remote.id);
      if (current) Object.assign(current, mapTodoist(remote, current.id, true));
      else {
        const mapped = mapTodoist(remote, nextId++, true);
        local.push(mapped);
        byTodoistId.set(remote.id, mapped);
      }
    }
    // Выполненные старше окна не нужны в выдаче /tasks, но локальные ID сохраняем.
    for (const task of local) {
      if (
        task.done &&
        task.todoistId &&
        !completedIds.has(task.todoistId) &&
        !activeIds.has(task.todoistId)
      ) {
        task.done = true;
      }
    }
  }
  return local;
}

function mapTodoist(remote: TodoistTask, id: number, completed = false): Task {
  return {
    id,
    text: remote.content,
    priority: localPriority(remote.priority),
    due: remote.due?.string ?? remote.due?.date ?? null,
    done: completed || Boolean(remote.checked || remote.completed_at),
    createdAt: remote.added_at ?? new Date().toISOString(),
    todoistId: remote.id,
    completedAt:
      remote.completed_at ?? (completed ? new Date().toISOString() : null),
  };
}

const allocateId = (tasks: Task[]) =>
  tasks.reduce((max, task) => Math.max(max, task.id), 0) + 1;

function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const rank = { high: 3, med: 2, low: 1 } as const;
    return rank[b.priority] - rank[a.priority] || a.id - b.id;
  });
}

async function runLocal({
  action,
  text,
  id,
  priority,
  due,
  clearDue,
  includeDone,
}: Args) {
  const tasks = await load();
  switch (action) {
    case "add": {
      if (!text) return { ok: false, error: "Для add нужен text" };
      const task: Task = {
        id: allocateId(tasks),
        text,
        priority: priority ?? "med",
        due: due ?? null,
        done: false,
        createdAt: new Date().toISOString(),
      };
      tasks.push(task);
      await save(tasks);
      return { ok: true, source: "local", added: task, total: tasks.length };
    }
    case "list": {
      const items = includeDone ? tasks : tasks.filter((task) => !task.done);
      return { ok: true, source: "local", count: items.length, tasks: items };
    }
    case "update": {
      if (!id) return { ok: false, error: "Для update нужен id" };
      const task = tasks.find((item) => item.id === id);
      if (!task) return { ok: false, error: `Задача ${id} не найдена` };
      if (text !== undefined) task.text = text;
      if (priority !== undefined) task.priority = priority;
      if (clearDue) task.due = null;
      else if (due !== undefined) task.due = due;
      await save(tasks);
      return { ok: true, source: "local", updated: task };
    }
    case "done": {
      if (!id) return { ok: false, error: "Для done нужен id" };
      const task = tasks.find((item) => item.id === id);
      if (!task) return { ok: false, error: `Задача ${id} не найдена` };
      task.done = true;
      task.completedAt = new Date().toISOString();
      await save(tasks);
      return { ok: true, source: "local", done: task };
    }
    case "remove": {
      if (!id) return { ok: false, error: "Для remove нужен id" };
      const index = tasks.findIndex((item) => item.id === id);
      if (index === -1) return { ok: false, error: `Задача ${id} не найдена` };
      const [removed] = tasks.splice(index, 1);
      await save(tasks);
      return { ok: true, source: "local", removed, total: tasks.length };
    }
  }
}
