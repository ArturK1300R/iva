// Тесты HTTP-клиента Todoist с подменой глобального fetch: сеть не трогаем.
// Соответствие приоритетов проверяется в todoist-projection.test.mjs — клиент говорит
// числами самого API и о наших low/med/high не знает.
import test from "node:test";
import assert from "node:assert/strict";
import { createTask, listActiveTasks, listCompletedTasks, listProjects } from "./todoist.ts";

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
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("нет токена → внятная ошибка", async () => {
  const saved = process.env.TODOIST_API_TOKEN;
  delete process.env.TODOIST_API_TOKEN;
  try {
    await assert.rejects(() => listActiveTasks(), /TODOIST_API_TOKEN не настроен/);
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
      if (call === 1) assert.match(String(url), /cursor=c1/, "второй запрос должен нести курсор");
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

// История лежит в items, а не в results: перепутать ключ значит молча получать пустую
// историю выполненного и никакой ошибки.
test("выполненные читаются из items и несут окно в запросе", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  let seen = "";
  await withFetch(
    async (url) => {
      seen = String(url);
      return json({ items: [{ id: "D" }], next_cursor: null });
    },
    async () => {
      const done = await listCompletedTasks("2026-05-08T00:00:00.000Z", "2026-08-06T00:00:00.000Z");
      assert.deepEqual(
        done.map((t) => t.id),
        ["D"],
      );
    },
  );
  assert.match(seen, /by_completion_date/);
  assert.match(seen, /since=2026-05-08/);
  assert.match(seen, /until=2026-08-06/);
});

test("проекты идут тем же пагинатором", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  await withFetch(
    async () => json({ results: [{ id: "p1", name: "Работа" }], next_cursor: null }),
    async () => {
      const projects = await listProjects();
      assert.deepEqual(projects, [{ id: "p1", name: "Работа" }]);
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
      return json({ id: "N", content: "x", project_id: "p", priority: 4, due: null });
    },
    async () => {
      await createTask({ content: "x", priority: 4, dueString: null });
      await createTask({ content: "y", priority: 1, dueString: "завтра" });
    },
  );
  assert.deepEqual(sent[0], { content: "x", priority: 4 }, "без срока поля due_string быть не должно");
  assert.deepEqual(sent[1], { content: "y", priority: 1, due_string: "завтра" });
});

test("создание задачи несёт ключ идемпотентности", async () => {
  process.env.TODOIST_API_TOKEN = "t";
  let headers = null;
  await withFetch(
    async (_url, init) => {
      headers = new Headers(init.headers);
      return json({ id: "N", content: "x", project_id: "p", priority: 1, due: null });
    },
    () => createTask({ content: "x", priority: 1 }),
  );
  assert.match(headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/, "повтор при обрыве сети не должен плодить дубли");
  assert.equal(headers.get("authorization"), "Bearer t");
});
