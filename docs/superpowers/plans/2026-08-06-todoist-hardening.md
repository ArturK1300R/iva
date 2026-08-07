# Todoist-хранилище задач — план реализации

> **Для агентов:** ОБЯЗАТЕЛЬНЫЙ СУБ-СКИЛЛ: используй superpowers:subagent-driven-development
> (рекомендуется) или superpowers:executing-plans, чтобы выполнять план задача за задачей.
> Шаги размечены чекбоксами (`- [ ]`).

**Цель:** довести интеграцию Todoist до продакшн-качества — одна проекция вместо двух,
кэш, который не растёт и не переиспользует id, лок вокруг записи вместо сети, названия
проектов в выдаче, тесты и документация.

**Архитектура:** вся логика проекции «Todoist → локальный кэш» выносится в чистый модуль
`agent/lib/todoist-projection.ts` без сети и файлов. Инструмент и sync-скрипт становятся
тонкими обёртками: сходить в сеть → применить чистую функцию → записать под локом. Кэш
переезжает на формат `{version, nextId, tasks}`, где счётчик id живёт отдельно от списка.

**Стек:** Node 24 (нативный стриппинг типов, `.ts` импортируется напрямую), TypeScript,
`node:test`, Todoist API v1, systemd user units.

**Спека:** `docs/superpowers/specs/2026-08-06-todoist-integration-design.md`

## Глобальные ограничения

- **Никогда не создавать в `agent/` файлов и симлинков с расширением `.js`.** Сборщик
  прочитает TypeScript как JavaScript и сервер не поднимется (`agent/instructions/16-own-source.md`).
- **Импорты внутри `agent/` пишутся со специфкатором `.js`, хотя файл — `.ts`**:
  `from "./todoist-projection.js"` при исходнике `todoist-projection.ts`. Это соглашение
  TypeScript, а не ошибка. Менять на `.ts` нельзя.
- **Тесты импортируют `.ts` напрямую**: `from "../agent/lib/todoist.ts"` — Node 24 стрипает
  типы при явном `.ts`-специфкаторе.
- **Имена тестовых файлов — `*.test.mjs`**, иначе CI их не подхватит. CI гоняет:
  `node --test agent/lib/*.test.mjs scripts/lib/*.test.mjs scripts/lib/menu/*.test.mjs scripts/*.test.mjs`
- **Комментарии и названия тестов — по-русски**, как в существующих `scripts/*.test.mjs`.
- **В сообщениях коммитов не упоминать Claude/Anthropic/ИИ ни в каком виде.**
- **`COMPLETED_WINDOW_DAYS = 90`** — одна константа и для запроса истории, и для ретенции.
- **Только хирургические изменения.** `saveJsonAtomic()` не трогать: это общее хранилище
  всех данных Ивы, права закрываются на уровне systemd-юнита.
- **Ветка:** `todoist-integration` в форке `ArturK1300R/iva`.

## Структура файлов

| Файл                                                                         | Ответственность                                                                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `agent/lib/todoist.ts` (правка)                                              | HTTP-клиент Todoist: аутентификация, пагинация, ошибки. Добавляется `listProjects()`       |
| `agent/lib/todoist-projection.ts` (новый)                                    | Чистая логика: миграция формата, проекция, ретенция, выдача коротких id. Ни сети, ни диска |
| `agent/lib/todoist-projection.test.mjs` (новый)                              | Тесты чистой функции — без сети и моков                                                    |
| `agent/lib/todoist.test.mjs` (новый)                                         | Тесты клиента с подменой `fetch`                                                           |
| `agent/tools/tasks.ts` (правка)                                              | Тонкая обёртка: сеть без лока → проекция → запись под локом                                |
| `scripts/todoist-sync.ts` (правка)                                           | То же самое для таймера; дублирующая логика удаляется                                      |
| `bin/iva.mjs:59` (правка)                                                    | Регистрация таймера в списке активации                                                     |
| `.env.example`, `docs/configuration.md`, `docs/ru/configuration.md` (правка) | Документация `TODOIST_API_TOKEN`                                                           |

---

### Task 1: Чистый модуль проекции

**Файлы:**

- Создать: `agent/lib/todoist-projection.ts`
- Тест: `agent/lib/todoist-projection.test.mjs`

**Интерфейсы:**

- Использует: `localPriority`, `type TodoistTask` из `agent/lib/todoist.ts`
- Отдаёт (на это опираются задачи 2–4):
  - `type Priority = "low" | "med" | "high"`
  - `interface Task { id: number; text: string; priority: Priority; due: string | null; done: boolean; createdAt: string; todoistId?: string; projectId?: string; completedAt?: string | null }`
  - `interface TaskCache { version: 2; nextId: number; tasks: Task[] }`
  - `COMPLETED_WINDOW_DAYS: number`
  - `migrate(raw: unknown): TaskCache`
  - `project(cache: TaskCache, active: TodoistTask[], completed: TodoistTask[] | null, now: string): TaskCache`
  - `adopt(cache: TaskCache, remote: TodoistTask, now: string): { cache: TaskCache; task: Task }`
  - `markDone(cache: TaskCache, todoistId: string, now: string): TaskCache`
  - `drop(cache: TaskCache, todoistId: string): TaskCache`
  - `sortTasks(tasks: Task[]): Task[]`

- [ ] **Шаг 1: Написать падающие тесты**

Создать `agent/lib/todoist-projection.test.mjs`:

```javascript
// Тесты чистой проекции Todoist → локальный кэш. Ни сети, ни файлов: функции чистые,
// поэтому моки не нужны вообще.
import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPLETED_WINDOW_DAYS,
  adopt,
  drop,
  markDone,
  migrate,
  project,
} from "../agent/lib/todoist-projection.ts";

const NOW = "2026-08-06T12:00:00.000Z";
const daysAgo = (n) => new Date(Date.parse(NOW) - n * 86_400_000).toISOString();

const remote = (id, over = {}) => ({
  id,
  content: `задача ${id}`,
  project_id: "p1",
  priority: 1,
  due: null,
  added_at: "2026-08-01T10:00:00.000Z",
  ...over,
});

const empty = () => ({ version: 2, nextId: 1, tasks: [] });

test("голый массив мигрирует в v2, id сохраняются, nextId выше максимума", () => {
  const cache = migrate([
    {
      id: 3,
      text: "три",
      priority: "med",
      due: null,
      done: false,
      createdAt: NOW,
    },
    {
      id: 7,
      text: "семь",
      priority: "low",
      due: null,
      done: true,
      createdAt: NOW,
    },
  ]);
  assert.equal(cache.version, 2);
  assert.equal(cache.nextId, 8, "nextId = max(id) + 1");
  assert.deepEqual(
    cache.tasks.map((t) => t.id),
    [3, 7],
  );
});

test("пустой вход мигрирует в пустой кэш", () => {
  assert.deepEqual(migrate(null), { version: 2, nextId: 1, tasks: [] });
  assert.deepEqual(migrate([]), { version: 2, nextId: 1, tasks: [] });
});

test("уже мигрированный кэш проходит насквозь без изменений", () => {
  const cache = { version: 2, nextId: 42, tasks: [] };
  assert.deepEqual(migrate(cache), cache);
});

test("новая удалённая задача получает следующий короткий id", () => {
  const next = project(empty(), [remote("A"), remote("B")], null, NOW);
  assert.deepEqual(
    next.tasks.map((t) => t.id),
    [1, 2],
  );
  assert.equal(next.nextId, 3);
  assert.deepEqual(
    next.tasks.map((t) => t.todoistId),
    ["A", "B"],
  );
});

test("существующая задача обновляется, короткий id сохраняется", () => {
  const first = project(empty(), [remote("A")], null, NOW);
  const second = project(
    first,
    [remote("A", { content: "переписана", priority: 4 })],
    null,
    NOW,
  );
  assert.equal(second.tasks.length, 1);
  assert.equal(second.tasks[0].id, 1, "короткий id не меняется");
  assert.equal(second.tasks[0].text, "переписана");
  assert.equal(second.tasks[0].priority, "high");
});

test("пропавшая из активных считается выполненной и получает completedAt", () => {
  const first = project(empty(), [remote("A")], null, NOW);
  const second = project(first, [], null, NOW);
  assert.equal(second.tasks[0].done, true);
  assert.equal(second.tasks[0].completedAt, NOW);
});

test("повторяющаяся задача, вернувшаяся в активные, снова открыта", () => {
  const first = project(empty(), [remote("A")], null, NOW);
  const closed = markDone(first, "A", NOW);
  assert.equal(closed.tasks[0].done, true);
  const reopened = project(closed, [remote("A")], null, NOW);
  assert.equal(
    reopened.tasks[0].done,
    false,
    "Todoist вернул её в активные — значит открыта",
  );
  assert.equal(reopened.tasks[0].completedAt, null);
});

test("выполненные старше окна выпадают, свежие остаются", () => {
  const cache = {
    version: 2,
    nextId: 3,
    tasks: [
      {
        id: 1,
        text: "старая",
        priority: "med",
        due: null,
        done: true,
        createdAt: NOW,
        todoistId: "X",
        completedAt: daysAgo(COMPLETED_WINDOW_DAYS + 1),
      },
      {
        id: 2,
        text: "свежая",
        priority: "med",
        due: null,
        done: true,
        createdAt: NOW,
        todoistId: "Y",
        completedAt: daysAgo(1),
      },
    ],
  };
  const next = project(cache, [], null, NOW);
  assert.deepEqual(
    next.tasks.map((t) => t.id),
    [2],
    "старая вычищена",
  );
});

test("nextId не убывает после ретенции и после drop", () => {
  const filled = project(empty(), [remote("A"), remote("B")], null, NOW);
  assert.equal(filled.nextId, 3);
  const afterDrop = drop(filled, "B");
  assert.equal(
    afterDrop.nextId,
    3,
    "счётчик не откатывается — иначе id переиспользуются",
  );
  assert.equal(afterDrop.tasks.length, 1);
  const added = project(afterDrop, [remote("A"), remote("C")], null, NOW);
  assert.equal(
    added.tasks.find((t) => t.todoistId === "C").id,
    3,
    "новый id, а не освободившийся 2",
  );
});

test("выполненные из окна подхватываются с их completed_at", () => {
  const done = remote("Z", { checked: true, completed_at: daysAgo(2) });
  const next = project(empty(), [], [done], NOW);
  assert.equal(next.tasks.length, 1);
  assert.equal(next.tasks[0].done, true);
  assert.equal(next.tasks[0].completedAt, daysAgo(2));
});

test("adopt добавляет одну задачу и возвращает её короткий id", () => {
  const { cache, task } = adopt(empty(), remote("N"), NOW);
  assert.equal(task.id, 1);
  assert.equal(cache.nextId, 2);
  const again = adopt(cache, remote("N", { content: "обновлена" }), NOW);
  assert.equal(again.task.id, 1, "повторный adopt не плодит дубликат");
  assert.equal(again.cache.tasks.length, 1);
});

test("drop удаляет запись по todoistId", () => {
  const filled = project(empty(), [remote("A")], null, NOW);
  const next = drop(filled, "A");
  assert.deepEqual(next.tasks, []);
});

test("проекция не мутирует входной кэш", () => {
  const cache = empty();
  const snapshot = JSON.stringify(cache);
  project(cache, [remote("A")], null, NOW);
  assert.equal(
    JSON.stringify(cache),
    snapshot,
    "вход должен остаться нетронутым",
  );
});
```

- [ ] **Шаг 2: Убедиться, что тесты падают**

Запустить: `node --test agent/lib/todoist-projection.test.mjs`
Ожидается: FAIL — `Cannot find module '../agent/lib/todoist-projection.ts'`

- [ ] **Шаг 3: Написать модуль**

Создать `agent/lib/todoist-projection.ts`:

```typescript
// Чистая проекция «Todoist → локальный кэш»: ни сети, ни диска. Кэш авторитетным не
// является никогда — он лишь помнит, какой короткий числовой id соответствует какому
// непрозрачному id Todoist, потому что модель оперирует «закрой 12», а не «закрой 6hCW8W».
import { localPriority, type TodoistTask } from "./todoist.js";

export type Priority = "low" | "med" | "high";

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

// Старый формат — голый массив задач. nextId выводится из максимума, чтобы миграция
// не переиспользовала уже выданные id.
export function migrate(raw: unknown): TaskCache {
  if (isCache(raw)) return raw;
  const tasks = Array.isArray(raw) ? (raw as Task[]) : [];
  const nextId = tasks.reduce((max, task) => Math.max(max, task.id), 0) + 1;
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
```

- [ ] **Шаг 4: Убедиться, что тесты проходят**

Запустить: `node --test agent/lib/todoist-projection.test.mjs`
Ожидается: PASS, 13 тестов.

- [ ] **Шаг 5: Проверить типы**

Запустить: `npm run typecheck`
Ожидается: без ошибок.

- [ ] **Шаг 6: Коммит**

```bash
git add agent/lib/todoist-projection.ts agent/lib/todoist-projection.test.mjs
git commit -m "tasks: extract the Todoist projection into a pure module

The tool and the sync script each carried their own copy of the same
projection and had already drifted apart on completedAt. One pure function
now owns it: no network, no disk, so its tests need no mocks. The cache gains
a version/nextId envelope so retention and remove stop rewinding the id
counter."
```

---

### Task 2: Перевести sync-скрипт на общий модуль

**Файлы:**

- Изменить: `scripts/todoist-sync.ts` (заменить целиком)

**Интерфейсы:**

- Использует: `migrate`, `project` из `agent/lib/todoist-projection.ts`; `listActiveTasks` из `agent/lib/todoist.ts`
- Отдаёт: ничего (исполняемый скрипт)

- [ ] **Шаг 1: Заменить содержимое скрипта**

Заменить `scripts/todoist-sync.ts` целиком:

```typescript
// Односторонняя проекция Todoist (источник истины) в data/tasks.json. Безопасен для
// systemd/cron: никогда не создаёт, не закрывает и не удаляет задачи в Todoist.
import { join } from "node:path";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "../agent/lib/json-store.ts";
import { migrate, project } from "../agent/lib/todoist-projection.ts";
import { listActiveTasks } from "../agent/lib/todoist.ts";

const DATA_DIR = process.env.ASSISTANT_DATA_DIR ?? "data";
const FILE = join(DATA_DIR, "tasks.json");
const LOCK = `${FILE}.lock`;

// Сеть — до лока: держать лок на время запроса значит отдавать живому чату
// «Задачи заняты другим ходом» вместо списка.
const active = await listActiveTasks();
const now = new Date().toISOString();

const token = await acquireLock(LOCK);
try {
  const next = project(
    migrate(await loadJsonStrict<unknown>(FILE, null)),
    active,
    null,
    now,
  );
  await saveJsonAtomic(FILE, next);
  console.log(
    `Todoist sync: ${active.length} active tasks, ${next.tasks.length} local mappings`,
  );
} finally {
  releaseLock(LOCK, token);
}
```

- [ ] **Шаг 2: Проверить типы**

Запустить: `npm run typecheck`
Ожидается: без ошибок.

- [ ] **Шаг 3: Прогнать скрипт на копии данных**

```bash
mkdir -p /tmp/sync-check
cp data/tasks.json /tmp/sync-check/tasks.json
ASSISTANT_DATA_DIR=/tmp/sync-check node --env-file=.env scripts/todoist-sync.ts
```

Ожидается: строка вида `Todoist sync: N active tasks, M local mappings`.

- [ ] **Шаг 4: Убедиться, что формат мигрировал и id сохранились**

```bash
python3 - <<'PY'
import json
before = json.load(open("data/tasks.json"))
after = json.load(open("/tmp/sync-check/tasks.json"))
before_tasks = before if isinstance(before, list) else before["tasks"]
print("формат после:", "v%s" % after.get("version"), "nextId:", after.get("nextId"))
pairs_before = {t["todoistId"]: t["id"] for t in before_tasks if t.get("todoistId")}
pairs_after = {t["todoistId"]: t["id"] for t in after["tasks"] if t.get("todoistId")}
moved = {k: (pairs_before[k], pairs_after[k]) for k in pairs_before if k in pairs_after and pairs_before[k] != pairs_after[k]}
print("сменивших короткий id:", len(moved), moved or "")
PY
rm -rf /tmp/sync-check
```

Ожидается: `формат после: v2`, `сменивших короткий id: 0`.

- [ ] **Шаг 5: Коммит**

```bash
git add scripts/todoist-sync.ts
git commit -m "sync: run the shared projection instead of a private copy"
```

---

### Task 3: Инструмент — лок вокруг записи, сеть снаружи

**Файлы:**

- Изменить: `agent/tools/tasks.ts:52-208` (блок `execute`, `runTodoist`, `syncFromTodoist`, `mapTodoist`, `allocateId`, `sortTasks`)

**Интерфейсы:**

- Использует: `migrate`, `project`, `adopt`, `markDone`, `drop`, `sortTasks`, `COMPLETED_WINDOW_DAYS`, `type TaskCache`, `type Task` из `agent/lib/todoist-projection.js`
- Отдаёт: неизменный контракт инструмента — действия `add | list | update | done | remove`

- [ ] **Шаг 1: Заменить импорты и хелперы хранилища**

В `agent/tools/tasks.ts` заменить блок импортов (строки 1–35) на:

```typescript
import { defineTool } from "eve/tools";
import { z } from "zod";
import { join } from "node:path";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "../lib/json-store.js";
import {
  closeTask,
  createTask,
  deleteTask,
  listActiveTasks,
  listCompletedTasks,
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
  type Priority,
  type Task,
  type TaskCache,
} from "../lib/todoist-projection.js";

const DATA_DIR = process.env.ASSISTANT_DATA_DIR ?? "data";
const FILE = join(DATA_DIR, "tasks.json");
const LOCK = `${FILE}.lock`;

const readCache = async (): Promise<TaskCache> =>
  migrate(await loadJsonStrict<unknown>(FILE, null));

// Лок держится только вокруг чтения-изменения-записи. Функция синхронная намеренно:
// так под локом физически не может оказаться сетевого запроса. LOCK_TIMEOUT_MS = 5 c,
// а таймаут HTTP-клиента — 15 c; держать лок на время запроса значило бы отдавать
// параллельному ходу «Задачи заняты другим ходом».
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
```

- [ ] **Шаг 2: Убрать лок из `execute`**

Заменить `execute` (строки 52–63) на:

```typescript
  async execute({ action, text, id, priority, due, clearDue, includeDone }) {
    try {
      return await run({ action, text, id, priority, due, clearDue, includeDone });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },
```

- [ ] **Шаг 3: Переписать `runTodoist`**

Заменить `runTodoist` и всё, что ниже до `runLocal` (то есть `syncFromTodoist`, `mapTodoist`,
`allocateId`, `sortTasks`), на:

```typescript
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
        priority: priority ?? "med",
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
      const target = await resolve(id);
      if (!target) return { ok: false, error: `Задача ${id} не найдена` };
      const updated = await updateTask(target, {
        content: text,
        priority,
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
```

- [ ] **Шаг 4: Починить локальный режим под новый формат**

В `runLocal` заменить первую строку `const tasks = await load();` на:

```typescript
const cache = await readCache();
const tasks = cache.tasks;
```

и каждый вызов `await save(tasks);` — на `await saveJsonAtomic(FILE, cache);`.
В ветке `add` заменить `id: allocateId(tasks),` на `id: cache.nextId++,`.

- [ ] **Шаг 5: Проверить типы**

Запустить: `npm run typecheck`
Ожидается: без ошибок. Если ругается на неиспользуемый `localPriority` или `TodoistTask` —
убрать их из импортов, они переехали в модуль проекции.

- [ ] **Шаг 6: Прогнать весь набор тестов**

Запустить: `node --test agent/lib/*.test.mjs scripts/lib/*.test.mjs scripts/lib/menu/*.test.mjs scripts/*.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 7: Коммит**

```bash
git add agent/tools/tasks.ts
git commit -m "tasks: hold the lock around the write, not around the network

acquireLock() gives up after 5s while the Todoist client waits up to 15s, so a
slow reply made a concurrent turn fail with 'tasks busy' instead of listing
them. Requests now run outside the lock and the commit callback is synchronous,
which makes it impossible to smuggle a request back under it."
```

---

### Task 4: Названия проектов в выдаче

**Файлы:**

- Изменить: `agent/lib/todoist.ts` (добавить `listProjects`)
- Изменить: `agent/tools/tasks.ts` (ветка `list`)

**Интерфейсы:**

- Отдаёт: `listProjects(): Promise<TodoistProject[]>`, `interface TodoistProject { id: string; name: string }`

- [ ] **Шаг 1: Добавить метод в клиент**

В `agent/lib/todoist.ts` после `listActiveTasks` добавить:

```typescript
export interface TodoistProject {
  id: string;
  name: string;
}

export async function listProjects(): Promise<TodoistProject[]> {
  return paginated<TodoistProject>("/projects?limit=200");
}
```

- [ ] **Шаг 2: Подставить названия в ветке `list`**

В `agent/tools/tasks.ts` в ветке `case "list"` заменить `return` на:

```typescript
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
```

и добавить `listProjects` в импорт из `../lib/todoist.js`.

- [ ] **Шаг 3: Проверить типы и тесты**

Запустить: `npm run typecheck && node --test agent/lib/*.test.mjs scripts/*.test.mjs`
Ожидается: без ошибок, PASS.

- [ ] **Шаг 4: Коммит**

```bash
git add agent/lib/todoist.ts agent/tools/tasks.ts
git commit -m "tasks: show which project a task belongs to

Fourteen projects and a listing that showed none of them: a Nugamedical task
and a household errand read identically. Names are resolved per call rather
than cached, so renaming a project in Todoist cannot desync the cache."
```

---

### Task 5: Тесты HTTP-клиента

**Файлы:**

- Создать: `agent/lib/todoist.test.mjs`

**Интерфейсы:**

- Использует: `listActiveTasks`, `createTask`, `todoistPriority`, `localPriority` из `agent/lib/todoist.ts`

- [ ] **Шаг 1: Написать падающие тесты**

Создать `agent/lib/todoist.test.mjs`:

```javascript
// Тесты HTTP-клиента Todoist с подменой глобального fetch: сеть не трогаем.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createTask,
  listActiveTasks,
  localPriority,
  todoistPriority,
} from "../agent/lib/todoist.ts";

const withFetch = async (impl, fn) => {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("приоритеты соответствуют друг другу в обе стороны", () => {
  assert.equal(todoistPriority("high"), 4);
  assert.equal(todoistPriority("med"), 3);
  assert.equal(todoistPriority("low"), 1);
  assert.equal(localPriority(4), "high");
  assert.equal(localPriority(3), "med");
  assert.equal(localPriority(1), "low");
});

test("нет токена → внятная ошибка", async () => {
  const saved = process.env.TODOIST_API_TOKEN;
  delete process.env.TODOIST_API_TOKEN;
  try {
    await assert.rejects(
      () => listActiveTasks(),
      /TODOIST_API_TOKEN не настроен/,
    );
  } finally {
    if (saved !== undefined) process.env.TODOIST_API_TOKEN = saved;
  }
});

test("401 → просьба перевыпустить токен, а не голый код", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  await withFetch(
    async () => json({ error: "unauthorized" }, 401),
    () => assert.rejects(() => listActiveTasks(), /перевыпусти/),
  );
});

test("429 доходит до вызывающего с кодом", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  await withFetch(
    async () => json({ error: "rate limited" }, 429),
    () => assert.rejects(() => listActiveTasks(), /429/),
  );
});

test("пагинация: два курсора собираются в один список", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  const pages = [
    { results: [{ id: "A" }], next_cursor: "c1" },
    { results: [{ id: "B" }], next_cursor: null },
  ];
  let call = 0;
  await withFetch(
    async (url) => {
      if (call === 1)
        assert.match(
          String(url),
          /cursor=c1/,
          "второй запрос должен нести курсор",
        );
      return json(pages[call++]);
    },
    async () => {
      const tasks = await listActiveTasks();
      assert.deepEqual(
        tasks.map((t) => t.id),
        ["A", "B"],
      );
      assert.equal(call, 2);
    },
  );
});

test("таймаут превращается в понятное сообщение", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  await withFetch(
    async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    },
    () => assert.rejects(() => listActiveTasks(), /превышено время ожидания/),
  );
});

test("createTask шлёт приоритет числом и due_string только при наличии срока", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  const sent = [];
  await withFetch(
    async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return json({
        id: "N",
        content: "x",
        project_id: "p",
        priority: 4,
        due: null,
      });
    },
    async () => {
      await createTask({ content: "x", priority: "high", dueString: null });
      await createTask({ content: "y", priority: "low", dueString: "завтра" });
    },
  );
  assert.deepEqual(
    sent[0],
    { content: "x", priority: 4 },
    "без срока поля due_string быть не должно",
  );
  assert.deepEqual(sent[1], {
    content: "y",
    priority: 1,
    due_string: "завтра",
  });
});
```

- [ ] **Шаг 2: Запустить и посмотреть, что падает**

Запустить: `node --test agent/lib/todoist.test.mjs`
Ожидается: тесты про приоритеты, отсутствие токена, пагинацию и `createTask` проходят сразу
(клиент уже это умеет). Если какой-то падает — чинить клиент, а не тест.

- [ ] **Шаг 3: Довести клиент до зелёного**

Если тест на 401 или таймаут падает — сверить формулировки сообщений в `request()`
(`agent/lib/todoist.ts`) с теми, что ждут тесты, и выровнять текст в коде.

- [ ] **Шаг 4: Убедиться, что всё зелёное**

Запустить: `node --test agent/lib/*.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 5: Коммит**

```bash
git add agent/lib/todoist.test.mjs
git commit -m "tasks: cover the Todoist client — auth, paging, timeouts"
```

---

### Task 6: Юниты, права и документация

**Файлы:**

- Изменить: `bin/iva.mjs:59`
- Изменить: `.env.example`
- Изменить: `docs/configuration.md`, `docs/ru/configuration.md`

**Интерфейсы:** нет (конфигурация и документация)

- [ ] **Шаг 1: Включить таймер в список активации**

В `bin/iva.mjs` строка 59:

```javascript
const TIMERS = [...MEMORY_TIMERS, UPDATE_TIMER];
```

заменить на:

```javascript
const TODOIST_TIMER = "iva-todoist-sync.timer";
const TIMERS = [...MEMORY_TIMERS, UPDATE_TIMER, TODOIST_TIMER];
```

Файл юнита копировать не нужно: `writeUnits()` (`bin/iva.mjs:238-259`) уже переносит любой
`deploy/iva-*.{service,timer}` с подстановкой `__PROJECT_DIR__` и `__NODE_BIN__`.

- [ ] **Шаг 2: Добавить ключ в `.env.example`**

В `.env.example` дописать:

```bash
# Todoist: с токеном задачи живут в Todoist, без него — в локальном data/tasks.json.
# Токен: https://todoist.com/app/settings/integrations/developer
TODOIST_API_TOKEN=
```

- [ ] **Шаг 3: Описать в документации**

В `docs/configuration.md` в таблицу переменных добавить строку:

```markdown
| `TODOIST_API_TOKEN` | — | Personal API token. When set, tasks live in Todoist and `data/tasks.json` becomes a cache mapping short numeric ids to Todoist ids. Without it the tasks tool keeps using the local JSON store. |
```

В `docs/ru/configuration.md` — ту же строку по-русски:

```markdown
| `TODOIST_API_TOKEN` | — | Личный API-токен. С ним задачи хранятся в Todoist, а `data/tasks.json` становится кэшем соответствия коротких номеров и id Todoist. Без него инструмент задач работает на локальном JSON. |
```

- [ ] **Шаг 4: Проверить, что таблица не разъехалась**

Открыть оба файла и убедиться, что новая строка стоит в той же таблице и с тем же числом
столбцов, что соседние.

- [ ] **Шаг 5: Коммит**

```bash
git add bin/iva.mjs .env.example docs/configuration.md docs/ru/configuration.md
git commit -m "todoist: activate the sync timer on fresh installs, document the token

writeUnits() already copies deploy/iva-*.{service,timer}, but only units listed
in TIMERS get enabled, so a fresh install wrote the timer and never started it."
```

---

### Task 7: Развёртывание и живая проверка

**Файлы:** нет (операции на VPS)

- [ ] **Шаг 1: Отправить ветку**

```bash
git push fork todoist-integration
```

- [ ] **Шаг 2: Забрать на VPS**

```bash
ssh brain 'cd ~/iva && git fetch fork todoist-integration && git merge --ff-only fork/todoist-integration'
```

Ожидается: fast-forward. Если git отказывается — на VPS остались правки, разобрать их
руками, не форсируя.

- [ ] **Шаг 3: Собрать и перезапустить**

```bash
ssh brain 'cd ~/iva && npm run build && systemctl --user restart iva && sleep 5 && systemctl --user is-active iva'
```

Ожидается: `active`.

- [ ] **Шаг 4: Применить юниты и починить права**

```bash
ssh brain 'cd ~/iva && node bin/iva.mjs doctor >/dev/null 2>&1; grep -c UMask ~/.config/systemd/user/iva-todoist-sync.service && chmod 600 data/tasks.json && systemctl --user start iva-todoist-sync.service && ls -l data/tasks.json'
```

Ожидается: `1` (UMask в живом юните), права `-rw-------` и после прогона таймера они такими
и остаются.

- [ ] **Шаг 5: Живой прогон на тестовой задаче**

```bash
ssh brain 'cd ~/iva && node --env-file=.env -e "
import(\"./agent/lib/todoist.ts\").then(async (t) => {
  const created = await t.createTask({ content: \"проверка Ивы — удалить\", priority: \"low\", dueString: null });
  console.log(\"создана\", created.id);
  await t.closeTask(created.id);
  console.log(\"закрыта\");
  await t.deleteTask(created.id);
  console.log(\"удалена\");
})"'
```

Ожидается: три строки. Задача создаётся, закрывается и удаляется — существующие задачи
не затрагиваются.

- [ ] **Шаг 6: Проверить, что кэш в новом формате и счётчик совпал**

```bash
ssh brain 'cd ~/iva && python3 -c "
import json; d=json.load(open(\"data/tasks.json\"))
print(\"версия:\", d[\"version\"], \"nextId:\", d[\"nextId\"])
print(\"активных в кэше:\", sum(1 for t in d[\"tasks\"] if not t[\"done\"]))
"'
```

Сверить число активных с тем, что показывает Todoist в приложении.

- [ ] **Шаг 7: Убедиться, что Ива отвечает**

Написать Иве в Telegram `/tasks` и проверить, что список приходит, содержит названия
проектов и не содержит ошибки «Задачи заняты другим ходом».

---

## Самопроверка плана

**Покрытие спеки:**

| Требование спеки                            | Задача                      |
| ------------------------------------------- | --------------------------- |
| Одна чистая функция проекции                | 1                           |
| Формат кэша v2 с `nextId`                   | 1                           |
| Лок вокруг записи, сеть снаружи             | 3                           |
| Окно и ретенция — одна константа 90 дней    | 1 (`COMPLETED_WINDOW_DAYS`) |
| Названия проектов в выдаче                  | 4                           |
| Таймер в `TIMERS`, `UMask=0077`, права 0600 | 6, 7                        |
| Документация `TODOIST_API_TOKEN`            | 6                           |
| Тесты проекции (9 случаев спеки)            | 1 (13 тестов)               |
| Тесты клиента (5 случаев спеки)             | 5 (7 тестов)                |
| Sync-скрипт без своей копии логики          | 2                           |

**Согласованность имён:** `project`, `adopt`, `markDone`, `drop`, `migrate`, `sortTasks`,
`COMPLETED_WINDOW_DAYS`, `TaskCache`, `Task`, `Priority` — одинаково объявлены в задаче 1 и
используются в задачах 2–4. `listProjects`/`TodoistProject` объявлены в задаче 4 и там же
используются.

**Не входит в план (по спеке):** двусторонняя синхронизация, `TODOIST_PROJECT_ID`,
обновление до апстримного 0.3.13, правка `saveJsonAtomic()`.
