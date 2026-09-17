// Чистая проекция «Todoist → локальный кэш»: ни сети, ни диска. Кэш авторитетным не
// является никогда — он лишь помнит, какой короткий числовой id соответствует какому
// непрозрачному id Todoist, потому что модель оперирует «закрой 12», а не «закрой 6hCW8W».
// Импорт только типа: `import type` стирается при компиляции, поэтому во время
// выполнения этот модуль ни от чего не зависит и тестируется без сети и без сборки.
import type { TodoistTask } from "./todoist.js";

export type Priority = "low" | "med" | "high";

// Соответствие приоритетов живёт здесь, а не в HTTP-клиенте: клиент говорит числами
// самого API, а «low/med/high» — наше внутреннее представление.
export const todoistPriority = (priority: Priority): number =>
  priority === "high" ? 4 : priority === "med" ? 3 : 1;

export const localPriority = (priority: number): Priority =>
  priority >= 4 ? "high" : priority >= 2 ? "med" : "low";

export interface Task {
  id: number;
  text: string;
  priority: Priority;
  due: string | null;
  done: boolean;
  createdAt: string;
  todoistId?: string;
  projectId?: string;
  completedAt?: string | null;
}

export interface TaskCache {
  version: 2;
  nextId: number;
  tasks: Task[];
}

// Одна константа и для запроса истории у Todoist, и для чистки кэша. Разъедутся —
// includeDone начнёт возвращать вычищенные задачи, и они получат новые короткие id.
export const COMPLETED_WINDOW_DAYS = 90;

const isCache = (raw: unknown): raw is TaskCache =>
  typeof raw === "object" &&
  raw !== null &&
  (raw as TaskCache).version === 2 &&
  Array.isArray((raw as TaskCache).tasks);

// Форма записи. Лишние поля форка (todoistId, projectId, completedAt) не проверяются:
// они необязательны и на арифметику id не влияют.
function isTask(value: unknown): value is Task {
  if (typeof value !== "object" || value === null) return false;
  const task = value as Record<string, unknown>;
  return (
    typeof task.id === "number" &&
    Number.isInteger(task.id) &&
    task.id > 0 &&
    typeof task.text === "string" &&
    (task.priority === "low" ||
      task.priority === "med" ||
      task.priority === "high") &&
    (task.due === null || typeof task.due === "string") &&
    typeof task.done === "boolean" &&
    typeof task.createdAt === "string"
  );
}

// Старый формат — голый массив задач. nextId выводится из максимума, чтобы миграция
// не переиспользовала уже выданные id.
// Файл лежит в data/ и правится руками, поэтому форма проверяется на входе: одна запись
// без целого id ломала Math.max → NaN → "id": null у ВСЕХ новых задач, и закрыть их было
// нельзя (схема тула требует целый положительный id), а запись null роняла разбор сырым
// TypeError. Такие записи пропускаются со строкой в журнал; чужой корень — явная ошибка:
// перезаписать его пустотой значит стереть данные.
export function migrate(raw: unknown, file = "tasks.json"): TaskCache {
  if (raw === null || raw === undefined)
    return { version: 2, nextId: 1, tasks: [] };
  const cache = isCache(raw) ? raw : null;
  if (!cache && !Array.isArray(raw))
    throw new Error(
      `${file} damaged (not a task array or a v2 cache) — fix or delete it`,
    );
  const stored: unknown[] = cache ? cache.tasks : (raw as unknown[]);
  const tasks = stored.filter(isTask);
  if (tasks.length !== stored.length)
    console.warn(
      `${file}: пропущено ${stored.length - tasks.length} записей не по форме, читаются остальные ${tasks.length}; файл починится следующей записью`,
    );
  // Счётчик из файла тоже правится руками: мусор или откат назад выдал бы уже занятый id.
  const maxId = tasks.reduce((max, task) => Math.max(max, task.id), 0);
  const stamped = cache?.nextId;
  const nextId =
    typeof stamped === "number" && Number.isInteger(stamped) && stamped > maxId
      ? stamped
      : maxId + 1;
  return { version: 2, nextId, tasks };
}

const clone = (cache: TaskCache): TaskCache => ({
  version: 2,
  nextId: cache.nextId,
  tasks: cache.tasks.map((task) => ({ ...task })),
});

function fill(
  target: Task,
  remote: TodoistTask,
  now: string,
  completed: boolean,
): Task {
  const done = completed || Boolean(remote.checked || remote.completed_at);
  target.text = remote.content;
  target.priority = localPriority(remote.priority);
  target.due = remote.due?.string ?? remote.due?.date ?? null;
  target.done = done;
  target.createdAt = remote.added_at ?? target.createdAt ?? now;
  target.todoistId = remote.id;
  target.projectId = remote.project_id;
  target.completedAt = done
    ? (remote.completed_at ?? target.completedAt ?? now)
    : null;
  return target;
}

function upsert(
  cache: TaskCache,
  remote: TodoistTask,
  now: string,
  completed: boolean,
): Task {
  const existing = cache.tasks.find((task) => task.todoistId === remote.id);
  if (existing) return fill(existing, remote, now, completed);
  const task = fill({ id: cache.nextId++ } as Task, remote, now, completed);
  cache.tasks.push(task);
  return task;
}

// Записи о выполненном старше окна выкидываем: кэш иначе растёт вечно, а читается он
// целиком при каждой операции и каждые пять минут таймером. nextId при этом не трогаем.
function retain(cache: TaskCache, now: string): void {
  const horizon = Date.parse(now) - COMPLETED_WINDOW_DAYS * 86_400_000;
  cache.tasks = cache.tasks.filter((task) => {
    if (!task.done) return true;
    const at = task.completedAt ? Date.parse(task.completedAt) : NaN;
    return Number.isNaN(at) || at >= horizon;
  });
}

// active — полный список активных задач Todoist. completed — история за окно или null,
// если её не запрашивали.
export function project(
  cache: TaskCache,
  active: TodoistTask[],
  completed: TodoistTask[] | null,
  now: string,
): TaskCache {
  const next = clone(cache);
  for (const remote of active) upsert(next, remote, now, false);

  // Пропала из активных — значит закрыта или удалена в другом клиенте. Обычный REST-список
  // удалённые не возвращает, различить их нельзя, поэтому считаем закрытой.
  const activeIds = new Set(active.map((task) => task.id));
  for (const task of next.tasks) {
    if (task.todoistId && !task.done && !activeIds.has(task.todoistId)) {
      task.done = true;
      task.completedAt ??= now;
    }
  }

  if (completed)
    for (const remote of completed) upsert(next, remote, now, true);
  retain(next, now);
  return next;
}

export function adopt(
  cache: TaskCache,
  remote: TodoistTask,
  now: string,
): { cache: TaskCache; task: Task } {
  const next = clone(cache);
  const task = upsert(next, remote, now, false);
  return { cache: next, task };
}

export function markDone(
  cache: TaskCache,
  todoistId: string,
  now: string,
): TaskCache {
  const next = clone(cache);
  const task = next.tasks.find((item) => item.todoistId === todoistId);
  if (task) {
    task.done = true;
    task.completedAt = now;
  }
  return next;
}

export function drop(cache: TaskCache, todoistId: string): TaskCache {
  const next = clone(cache);
  next.tasks = next.tasks.filter((task) => task.todoistId !== todoistId);
  return next;
}

export function sortTasks(tasks: Task[]): Task[] {
  const rank = { high: 3, med: 2, low: 1 } as const;
  return [...tasks].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    return rank[b.priority] - rank[a.priority] || a.id - b.id;
  });
}
