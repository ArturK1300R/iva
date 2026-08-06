/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Тесты чистой проекции Todoist → локальный кэш. Ни сети, ни файлов: функции чистые,
// поэтому моки не нужны вообще.
import { strict as assert } from "node:assert";
import test from "node:test";
import {
  COMPLETED_WINDOW_DAYS,
  adopt,
  drop,
  localPriority,
  markDone,
  migrate,
  project,
  todoistPriority,
  type TaskCache,
} from "./todoist-projection.ts";
import type { TodoistTask } from "./todoist.ts";

const NOW = "2026-08-06T12:00:00.000Z";
const daysAgo = (n: number) =>
  new Date(Date.parse(NOW) - n * 86_400_000).toISOString();

const remote = (id: string, over: Partial<TodoistTask> = {}): TodoistTask => ({
  id,
  content: `задача ${id}`,
  project_id: "p1",
  priority: 1,
  due: null,
  added_at: "2026-08-01T10:00:00.000Z",
  ...over,
});

const empty = (): TaskCache => ({ version: 2, nextId: 1, tasks: [] });

test("приоритеты соответствуют друг другу в обе стороны", () => {
  assert.equal(todoistPriority("high"), 4);
  assert.equal(todoistPriority("med"), 3);
  assert.equal(todoistPriority("low"), 1);
  assert.equal(localPriority(4), "high");
  assert.equal(localPriority(3), "med");
  assert.equal(localPriority(1), "low");
  // Todoist знает четыре уровня, мы три: p2 не должен молча стать «низким».
  assert.equal(localPriority(2), "med");
});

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
  const cache: TaskCache = { version: 2, nextId: 42, tasks: [] };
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
  assert.equal(second.tasks[0]?.id, 1, "короткий id не меняется");
  assert.equal(second.tasks[0]?.text, "переписана");
  assert.equal(second.tasks[0]?.priority, "high");
});

test("пропавшая из активных считается выполненной и получает completedAt", () => {
  const first = project(empty(), [remote("A")], null, NOW);
  const second = project(first, [], null, NOW);
  assert.equal(second.tasks[0]?.done, true);
  assert.equal(second.tasks[0]?.completedAt, NOW);
});

test("повторяющаяся задача, вернувшаяся в активные, снова открыта", () => {
  const first = project(empty(), [remote("A")], null, NOW);
  const closed = markDone(first, "A", NOW);
  assert.equal(closed.tasks[0]?.done, true);
  const reopened = project(closed, [remote("A")], null, NOW);
  assert.equal(
    reopened.tasks[0]?.done,
    false,
    "Todoist вернул её в активные — значит открыта",
  );
  assert.equal(reopened.tasks[0]?.completedAt, null);
});

test("выполненные старше окна выпадают, свежие остаются", () => {
  const cache: TaskCache = {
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
    added.tasks.find((t) => t.todoistId === "C")?.id,
    3,
    "новый id, а не освободившийся 2",
  );
});

test("выполненные из окна подхватываются с их completed_at", () => {
  const done = remote("Z", { checked: true, completed_at: daysAgo(2) });
  const next = project(empty(), [], [done], NOW);
  assert.equal(next.tasks.length, 1);
  assert.equal(next.tasks[0]?.done, true);
  assert.equal(next.tasks[0]?.completedAt, daysAgo(2));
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
