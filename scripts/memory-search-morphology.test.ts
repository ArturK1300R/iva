/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Морфология запроса: карточка написана в одной словоформе («фактура»), а спрашивают в другой
// («фактуру»). FTS5-префикс тут не спасает — он растит слово вправо, а падежное окончание надо
// срезать. Плюс coverage() сверяет токен подстрокой, поэтому нужная карточка получала
// минимальный вес и проваливалась под случайные совпадения.
import "./lib/ts-esm-hooks.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TARGET = "cards/decisions/платёжная-дисциплина.md";

function makeVault(): string {
  const root = mkdtempSync(join(tmpdir(), "memsearch-"));
  mkdirSync(join(root, "cards", "decisions"), { recursive: true });
  const write = (rel: string, text: string) =>
    writeFileSync(join(root, rel), text, "utf8");

  write(
    TARGET,
    `---
type: decision
description: Счёт-фактура выписывается в день отгрузки, будущей датой
status: active
---
# Платёжная дисциплина

Счёт-фактура выписывается в день отгрузки, будущей датой — плюс девять дней
от выставления. Задним числом фактуры не выставляются.
`,
  );

  // Приманка: содержит слово «дилеру» ровно в той форме, что в запросе, но про фактуры
  // в ней нет ни слова. До фикса именно она обгоняла нужную карточку.
  write(
    "cards/decisions/поездка-в-корею.md",
    `---
type: decision
description: Дипломы дилерам по итогам поездки
status: active
---
# Поездка дилеров в Корею

Каждому дилеру вручается диплом президента. Дилеру из Польши поездка оплачивается
отдельно, дилеру из Молдовы — за свой счёт.
`,
  );

  return root;
}

test("запрос в косвенном падеже находит карточку («фактуру» → «фактура»)", async () => {
  process.env.ASSISTANT_VAULT_DIR = makeVault();
  delete process.env.MEMORY_SEARCH_MODE;
  const { searchMemory } = await import("../agent/tools/memory_search.ts");

  const res = await searchMemory({
    query: "когда выписывать фактуру дилеру",
    limit: 3,
  });

  assert.equal(res.hits[0]?.file, TARGET);
});

test("точная словоформа продолжает работать", async () => {
  process.env.ASSISTANT_VAULT_DIR = makeVault();
  delete process.env.MEMORY_SEARCH_MODE;
  const { searchMemory } = await import("../agent/tools/memory_search.ts");

  const res = await searchMemory({ query: "счёт-фактура отгрузка", limit: 3 });

  assert.equal(res.hits[0]?.file, TARGET);
});

// Стемминг схлопывает словоформы («фактуру» и «фактурой» → «фактур»), а contentTokens
// обещал уникальность до него. Дубль стема удваивал вес термина в idf/coverage и в наивном
// поиске: повтор одного слова в разных падежах перекашивал ранжирование на ровном месте.
test("вторая словоформа того же слова не удваивает вес термина", async () => {
  process.env.ASSISTANT_VAULT_DIR = makeVault();
  delete process.env.MEMORY_SEARCH_MODE;
  const { searchMemory } = await import("../agent/tools/memory_search.ts");

  const once = await searchMemory({ query: "фактуру дилеру", limit: 3 });
  const twice = await searchMemory({
    query: "фактуру фактурой дилеру",
    limit: 3,
  });

  assert.deepEqual(twice.hits, once.hits);
});

test("слово, которого в корпусе нет вовсе, не подтягивает мусор", async () => {
  process.env.ASSISTANT_VAULT_DIR = makeVault();
  delete process.env.MEMORY_SEARCH_MODE;
  const { searchMemory } = await import("../agent/tools/memory_search.ts");

  const res = await searchMemory({ query: "криптовалюта", limit: 3 });

  assert.equal(res.hits.length, 0);
});
