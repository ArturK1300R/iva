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
  listProjects,
  updateTask,
} from "../lib/todoist.js";
import {
  COMPLETED_WINDOW_DAYS,
  adopt,
  drop,
  markDone,
  migrate,
  project,
  sortTasks,
  todoistPriority,
  type Priority,
  type Task,
  type TaskCache,
} from "../lib/todoist-projection.js";

const DATA_DIR = dataDir();
const FILE = join(DATA_DIR, "tasks.json");
const LOCK = `${FILE}.lock`;

const readCache = async (): Promise<TaskCache> =>
  migrate(await loadJsonStrict<unknown>(FILE, null));

// Лок держится только вокруг чтения-изменения-записи. Колбэк синхронный намеренно:
// так под локом физически не может оказаться сетевого запроса. Лок ждёт 5 с и через
// 15 с считается протухшим, а таймаут HTTP-клиента — те же 15 с; держать лок на время
// запроса значило бы отдавать параллельному ходу «Задачи заняты другим ходом», а к концу
// медленного запроса ещё и писать поверх чужого лока.
async function commit(fn: (cache: TaskCache) => TaskCache): Promise<TaskCache> {
  const token = await acquireLock(LOCK);
  try {
    const next = fn(migrate(await loadJsonStrict<unknown>(FILE, null)));
    await saveJsonAtomic(FILE, next);
    return next;
  } finally {
    releaseLock(LOCK, token);
  }
}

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
    try {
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
  const now = () => new Date().toISOString();

  switch (action) {
    case "add": {
      if (!text) return { ok: false, error: "Для add нужен text" };
      const created = await createTask({
        content: text,
        priority: todoistPriority(priority ?? "med"),
        dueString: due ?? null,
      });
      let added: Task | undefined;
      const cache = await commit((c) => {
        const result = adopt(c, created, now());
        added = result.task;
        return result.cache;
      });
      return {
        ok: true,
        source: "todoist",
        added,
        total: cache.tasks.filter((t) => !t.done).length,
      };
    }
    case "list": {
      const active = await listActiveTasks();
      const completed = includeDone
        ? await listCompletedTasks(...completedWindow())
        : null;
      const cache = await commit((c) => project(c, active, completed, now()));
      const items = includeDone
        ? cache.tasks
        : cache.tasks.filter((task) => !task.done);
      // Названия проектов не храним в кэше: проект переименуют — и кэш разойдётся с
      // Todoist. Спрашиваем каждый раз; если /projects недоступен, список всё равно
      // отдаём, просто без названий.
      const names = new Map(
        (await listProjects().catch(() => [])).map((p) => [p.id, p.name]),
      );
      const view = sortTasks(items).map((task) => ({
        ...task,
        project: task.projectId ? (names.get(task.projectId) ?? null) : null,
      }));
      return { ok: true, source: "todoist", count: items.length, tasks: view };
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
      const target = await resolve(id);
      if (!target) return { ok: false, error: `Задача ${id} не найдена` };
      const updated = await updateTask(target, {
        content: text,
        priority:
          priority === undefined ? undefined : todoistPriority(priority),
        dueString: clearDue ? null : due,
      });
      let result: Task | undefined;
      await commit((c) => {
        const next = adopt(c, updated, now());
        result = next.task;
        return next.cache;
      });
      return { ok: true, source: "todoist", updated: result };
    }
    case "done": {
      if (!id) return { ok: false, error: "Для done нужен id" };
      const target = await resolve(id);
      if (!target) return { ok: false, error: `Задача ${id} не найдена` };
      await closeTask(target);
      const cache = await commit((c) => markDone(c, target, now()));
      const task = cache.tasks.find((item) => item.todoistId === target);
      return { ok: true, source: "todoist", done: task };
    }
    case "remove": {
      if (!id) return { ok: false, error: "Для remove нужен id" };
      const target = await resolve(id);
      if (!target) return { ok: false, error: `Задача ${id} не найдена` };
      const before = (await readCache()).tasks.find(
        (item) => item.todoistId === target,
      );
      await deleteTask(target);
      const cache = await commit((c) => drop(c, target));
      return {
        ok: true,
        source: "todoist",
        removed: before,
        total: cache.tasks.filter((t) => !t.done).length,
      };
    }
  }
}

// Короткий id → id Todoist. Чтение без лока: кэш поддерживает таймер, а если задачу
// удалили из телефона между разрешением и вызовом, Todoist ответит 404 и мы отдадим
// его текстом наружу.
async function resolve(id: number): Promise<string | null> {
  const cache = await readCache();
  return cache.tasks.find((task) => task.id === id)?.todoistId ?? null;
}

function completedWindow(): [string, string] {
  const until = new Date();
  const since = new Date(until.getTime() - COMPLETED_WINDOW_DAYS * 86_400_000);
  return [since.toISOString(), until.toISOString()];
}

// Локальный режим в сеть не ходит, поэтому лок спокойно держится на всю операцию:
// разбивать её на «прочитал — подумал — записал» здесь нечем и незачем.
async function runLocal(args: Args) {
  const token = await acquireLock(LOCK);
  try {
    return await runLocalLocked(args);
  } finally {
    releaseLock(LOCK, token);
  }
}

async function runLocalLocked({
  action,
  text,
  id,
  priority,
  due,
  clearDue,
  includeDone,
}: Args) {
  const cache = await readCache();
  const tasks = cache.tasks;
  switch (action) {
    case "add": {
      if (!text) return { ok: false, error: "Для add нужен text" };
      const task: Task = {
        id: cache.nextId++,
        text,
        priority: priority ?? "med",
        due: due ?? null,
        done: false,
        createdAt: new Date().toISOString(),
      };
      tasks.push(task);
      await saveJsonAtomic(FILE, cache);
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
      await saveJsonAtomic(FILE, cache);
      return { ok: true, source: "local", updated: task };
    }
    case "done": {
      if (!id) return { ok: false, error: "Для done нужен id" };
      const task = tasks.find((item) => item.id === id);
      if (!task) return { ok: false, error: `Задача ${id} не найдена` };
      task.done = true;
      task.completedAt = new Date().toISOString();
      await saveJsonAtomic(FILE, cache);
      return { ok: true, source: "local", done: task };
    }
    case "remove": {
      if (!id) return { ok: false, error: "Для remove нужен id" };
      const index = tasks.findIndex((item) => item.id === id);
      if (index === -1) return { ok: false, error: `Задача ${id} не найдена` };
      const [removed] = tasks.splice(index, 1);
      await saveJsonAtomic(FILE, cache);
      return { ok: true, source: "local", removed, total: tasks.length };
    }
  }
}
