/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Ночной пересчёт индекса упирается в лимит Jina (100k токенов/мин): корпус vault больше
// окна, провайдер отвечает 429, embedTexts бросал — и индекс не пересобирался вовсе.
// Здесь проверяем, что при явно разрешённых повторах батч переигрывается после паузы,
// а поведение по умолчанию (интерактивный memory_search) остаётся мгновенным броском.
import { strict as assert } from "node:assert";
import test from "node:test";
import { embedTexts } from "../agent/lib/embeddings.ts";

type FetchImpl = typeof globalThis.fetch;

// Сеть не трогаем, время — тоже: подменённый setTimeout запоминает запрошенную паузу
// и стреляет немедленно, поэтому весь файл пробегает за миллисекунды.
async function withStubs(
  impl: FetchImpl,
  fn: (delays: number[]) => Promise<void>,
): Promise<void> {
  const delays: number[] = [];
  const savedFetch = globalThis.fetch;
  const savedTimeout = globalThis.setTimeout;
  const savedKeys = {
    jina: process.env.JINA_API_KEY,
    deepinfra: process.env.DEEPINFRA_API_KEY,
    provider: process.env.MEMORY_EMBED_PROVIDER,
    url: process.env.MEMORY_EMBED_URL,
    model: process.env.MEMORY_EMBED_MODEL,
  };
  globalThis.fetch = impl;
  globalThis.setTimeout = ((cb: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return savedTimeout(cb, 0);
  }) as typeof globalThis.setTimeout;
  process.env.JINA_API_KEY = "test-key";
  delete process.env.DEEPINFRA_API_KEY;
  delete process.env.MEMORY_EMBED_PROVIDER;
  delete process.env.MEMORY_EMBED_URL;
  delete process.env.MEMORY_EMBED_MODEL;
  try {
    await fn(delays);
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.setTimeout = savedTimeout;
    for (const [name, value] of [
      ["JINA_API_KEY", savedKeys.jina],
      ["DEEPINFRA_API_KEY", savedKeys.deepinfra],
      ["MEMORY_EMBED_PROVIDER", savedKeys.provider],
      ["MEMORY_EMBED_URL", savedKeys.url],
      ["MEMORY_EMBED_MODEL", savedKeys.model],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const sentInputs = (init?: RequestInit): string[] => {
  const body: unknown = JSON.parse(
    typeof init?.body === "string" ? init.body : "null",
  );
  return (body as { input: string[] }).input;
};

// Ответ провайдера: по одному вектору на текст батча, чтобы в тесте было видно и порядок,
// и то, что повторно уходит ИМЕННО тот же батч.
const ok = (batch: string[]): Response =>
  new Response(
    JSON.stringify({ data: batch.map((t) => ({ embedding: [t.length, 0] })) }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

const tooMany = (retryAfter?: string): Response =>
  new Response("Token rate limit exceeded: 102,161/100,000 tokens per minute", {
    status: 429,
    headers: retryAfter ? { "Retry-After": retryAfter } : {},
  });

test("429 с Retry-After: тот же батч уходит повторно, векторы собраны целиком", async () => {
  const seen: string[][] = [];
  let calls = 0;
  await withStubs(
    (_input, init) => {
      const batch = sentInputs(init);
      seen.push(batch);
      calls++;
      return Promise.resolve(calls === 1 ? tooMany("2") : ok(batch));
    },
    async (delays) => {
      const vectors = await embedTexts(["a", "bb", "ccc"], {
        batchSize: 2,
        retriesOn429: 5,
      });

      assert.deepEqual(seen, [["a", "bb"], ["a", "bb"], ["ccc"]]);
      assert.deepEqual(delays, [2000]); // Retry-After в секундах
      assert.deepEqual(vectors, [
        [1, 0],
        [2, 0],
        [3, 0],
      ]);
    },
  );
});

test("429 без Retry-After: ждём окно лимита Jina — минуту с запасом", async () => {
  let calls = 0;
  await withStubs(
    (_input, init) => {
      const batch = sentInputs(init);
      calls++;
      return Promise.resolve(calls === 1 ? tooMany() : ok(batch));
    },
    async (delays) => {
      const vectors = await embedTexts(["a"], {
        batchSize: 64,
        retriesOn429: 5,
      });

      assert.deepEqual(delays, [65_000]);
      assert.deepEqual(vectors, [[1, 0]]);
    },
  );
});

test("битый Retry-After не превращается в мгновенный повтор", async () => {
  let calls = 0;
  await withStubs(
    (_input, init) => {
      const batch = sentInputs(init);
      calls++;
      return Promise.resolve(
        calls === 1 ? tooMany("Wed, 21 Oct 2026 07:28:00 GMT") : ok(batch),
      );
    },
    async (delays) => {
      await embedTexts(["a"], { batchSize: 64, retriesOn429: 5 });

      assert.deepEqual(delays, [65_000]);
    },
  );
});

test("по умолчанию повторов нет: 429 бросает сразу и без ожидания", async () => {
  let calls = 0;
  await withStubs(
    () => {
      calls++;
      return Promise.resolve(tooMany("2"));
    },
    async (delays) => {
      await assert.rejects(
        () => embedTexts(["a"]),
        /embeddings HTTP 429: Token rate limit exceeded/u,
      );

      assert.equal(calls, 1);
      assert.deepEqual(delays, []);
    },
  );
});

test("повторы исчерпаны → та же ошибка, что и раньше", async () => {
  let calls = 0;
  await withStubs(
    () => {
      calls++;
      return Promise.resolve(tooMany("1"));
    },
    async (delays) => {
      await assert.rejects(
        () => embedTexts(["a"], { batchSize: 64, retriesOn429: 2 }),
        /embeddings HTTP 429: Token rate limit exceeded/u,
      );

      assert.equal(calls, 3); // первая попытка + два повтора
      assert.deepEqual(delays, [1000, 1000]);
    },
  );
});

test("бюджет повторов свой у каждого батча, а не один на весь прогон", async () => {
  const seen429 = new Set<string>();
  await withStubs(
    (_input, init) => {
      const batch = sentInputs(init);
      const key = batch.join("|");
      if (seen429.has(key)) return Promise.resolve(ok(batch));
      seen429.add(key);
      return Promise.resolve(tooMany("1"));
    },
    async (delays) => {
      const vectors = await embedTexts(["a", "bb"], {
        batchSize: 1,
        retriesOn429: 1,
      });

      assert.deepEqual(delays, [1000, 1000]); // по одному повтору на каждый из двух батчей
      assert.deepEqual(vectors, [
        [1, 0],
        [2, 0],
      ]);
    },
  );
});

test("Retry-After 0 или отрицательный — не повод бить в лимит сразу", async () => {
  for (const header of ["0", "-5"]) {
    let calls = 0;
    await withStubs(
      (_input, init) => {
        const batch = sentInputs(init);
        calls++;
        return Promise.resolve(calls === 1 ? tooMany(header) : ok(batch));
      },
      async (delays) => {
        await embedTexts(["a"], { batchSize: 64, retriesOn429: 3 });

        assert.deepEqual(delays, [65_000], `Retry-After: ${header}`);
      },
    );
  }
});

test("огромный Retry-After обрезается: ночной юнит не должен спать до убийства", async () => {
  let calls = 0;
  await withStubs(
    (_input, init) => {
      const batch = sentInputs(init);
      calls++;
      return Promise.resolve(calls === 1 ? tooMany("3600") : ok(batch));
    },
    async (delays) => {
      await embedTexts(["a"], { batchSize: 64, retriesOn429: 3 });

      assert.deepEqual(delays, [120_000]);
    },
  );
});

test("векторов меньше, чем входов → ошибка вместо сдвига чужих векторов", async () => {
  let calls = 0;
  await withStubs(
    () => {
      calls++;
      return Promise.resolve(
        new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    },
    async (delays) => {
      await assert.rejects(
        () => embedTexts(["a", "bb"], { batchSize: 64, retriesOn429: 3 }),
        /embeddings: провайдер вернул 1 векторов на 2 входов/u,
      );

      assert.equal(calls, 1); // это не лимит — повторять нечего
      assert.deepEqual(delays, []);
    },
  );
});

test("не-429 не ретраится даже при разрешённых повторах", async () => {
  let calls = 0;
  await withStubs(
    () => {
      calls++;
      return Promise.resolve(new Response("boom", { status: 500 }));
    },
    async (delays) => {
      await assert.rejects(
        () => embedTexts(["a"], { batchSize: 64, retriesOn429: 5 }),
        /HTTP 500/u,
      );

      assert.equal(calls, 1);
      assert.deepEqual(delays, []);
    },
  );
});
