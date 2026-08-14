/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */

import { strict as assert } from "node:assert";
import test from "node:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "telegram-daily.ts",
);

interface ToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

interface FakeBridge {
  readonly port: number;
  readonly calls: ToolCall[];
  close(): Promise<void>;
}

// Minimal stand-in for the bridge's MCP server: session header on initialize, one
// `data:` frame per tools/call — the same wire shape the real streamable-http server uses.
async function startFakeBridge(
  answers: (call: ToolCall) => string,
): Promise<FakeBridge> {
  const calls: ToolCall[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as {
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "test-session",
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      const call: ToolCall = {
        name: body.params?.name ?? "",
        args: body.params?.arguments ?? {},
      };
      calls.push(call);
      const text = answers(call);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: {
            content: [{ type: "text", text }],
            structuredContent: { result: text },
            isError: false,
          },
        })}\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake bridge did not bind a port");
  }
  return {
    port: address.port,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runScript(
  port: number,
  vault: string,
  date?: string,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      date === undefined ? [SCRIPT] : [SCRIPT, date],
      {
        env: {
          ...process.env,
          BRIDGE_MCP_PORT: String(port),
          ASSISTANT_VAULT_DIR: vault,
          ASSISTANT_TIMEZONE: "UTC",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const CHATS =
  "chat 555: <<<UNTRUSTED>Andrei</UNTRUSTED>>> (@andrei) — 12 сообщ., последнее 2026-08-07 20:00\n" +
  "chat 777: <<<UNTRUSTED>Marta</UNTRUSTED>>> — 3 сообщ., последнее 2026-06-01 10:00";

function historyLine(time: string, text: string): string {
  return `[2026-08-07 ${time}] in <<<UNTRUSTED>Andrei</UNTRUSTED>>> (chat 555, msg 1) <<<UNTRUSTED>${text}</UNTRUSTED>>>`;
}

// Only chat 555 has anything on the target day; 777 answers the bridge's localized
// "nothing found", which carries no history lines.
function defaultAnswers(call: ToolCall): string {
  if (call.name === "list_chats") return CHATS;
  if (call.args.chat_id === 555) {
    return [
      historyLine("09:00", "привет"),
      historyLine("09:05", "как дела"),
    ].join("\n");
  }
  return "Ничего не найдено.";
}

test("writes the day's slice, skips chats without messages that day", async () => {
  const bridge = await startFakeBridge(defaultAnswers);
  const vault = await mkdtemp(join(tmpdir(), "tg-daily-"));
  try {
    const run = await runScript(bridge.port, vault, "2026-08-07");
    assert.equal(run.code, 0, run.stderr);

    const file = join(vault, "daily", "2026-08-07.md");
    const body = await readFile(file, "utf8");
    assert.match(body, /\[telegram-bridge\]/);
    assert.match(
      body,
      /### chat 555 · <<<UNTRUSTED>Andrei<\/UNTRUSTED>>> \(@andrei\)/,
    );
    assert.match(body, /привет/);
    assert.ok(
      !body.includes("chat 777"),
      "a chat with no messages that day must not get a section",
    );
    // The archive-wide counter from list_chats says nothing about this day — dropped.
    assert.ok(
      !body.includes("12 сообщ."),
      "archive-wide counter leaked into the slice",
    );
    assert.match(body, /<!-- telegram-bridge: 2026-08-07 -->/);

    const history = bridge.calls.filter((c) => c.name === "get_history");
    assert.equal(history.length, 2, "every chat is asked about the target day");
    assert.equal(history[0].args.from_iso, "2026-08-07T00:00:00");
    assert.equal(history[0].args.to_iso, "2026-08-07T23:59:59");
  } finally {
    await bridge.close();
  }
});

test("second run for the same date is a no-op", async () => {
  const bridge = await startFakeBridge(defaultAnswers);
  const vault = await mkdtemp(join(tmpdir(), "tg-daily-"));
  try {
    await runScript(bridge.port, vault, "2026-08-07");
    const file = join(vault, "daily", "2026-08-07.md");
    const first = await readFile(file, "utf8");

    const again = await runScript(bridge.port, vault, "2026-08-07");
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /already collected/);
    assert.equal(
      await readFile(file, "utf8"),
      first,
      "the day file was rewritten",
    );
  } finally {
    await bridge.close();
  }
});

test("a day with no personal messages writes nothing at all", async () => {
  const bridge = await startFakeBridge((call) =>
    call.name === "list_chats" ? CHATS : "Ничего не найдено.",
  );
  const vault = await mkdtemp(join(tmpdir(), "tg-daily-"));
  try {
    const run = await runScript(bridge.port, vault, "2026-08-07");
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /nothing to write/);
    assert.ok(
      !existsSync(join(vault, "daily", "2026-08-07.md")),
      "an empty day must not leave an empty section behind",
    );
  } finally {
    await bridge.close();
  }
});

test("hitting the per-chat cap is reported in the file, not silently dropped", async () => {
  const bridge = await startFakeBridge((call) =>
    call.name === "list_chats"
      ? CHATS
      : call.args.chat_id === 555
        ? Array.from({ length: 200 }, (_, i) =>
            historyLine("09:00", `сообщение ${i}`),
          ).join("\n")
        : "Ничего не найдено.",
  );
  const vault = await mkdtemp(join(tmpdir(), "tg-daily-"));
  try {
    const run = await runScript(bridge.port, vault, "2026-08-07");
    assert.equal(run.code, 0, run.stderr);
    const body = await readFile(join(vault, "daily", "2026-08-07.md"), "utf8");
    assert.match(body, /достигнут потолок 200/);
  } finally {
    await bridge.close();
  }
});

test("without an explicit date it asks for a whole single day", async () => {
  const bridge = await startFakeBridge(defaultAnswers);
  const vault = await mkdtemp(join(tmpdir(), "tg-daily-"));
  try {
    const run = await runScript(bridge.port, vault);
    assert.equal(run.code, 0, run.stderr);
    const history = bridge.calls.filter((c) => c.name === "get_history");
    assert.ok(history.length > 0, "no history was requested");
    assert.match(
      String(history[0].args.from_iso),
      /^\d{4}-\d{2}-\d{2}T00:00:00$/,
    );
    assert.match(
      String(history[0].args.to_iso),
      /^\d{4}-\d{2}-\d{2}T23:59:59$/,
    );
  } finally {
    await bridge.close();
  }
});

test("a bad date argument fails loudly instead of guessing", async () => {
  const bridge = await startFakeBridge(defaultAnswers);
  const vault = await mkdtemp(join(tmpdir(), "tg-daily-"));
  try {
    const run = await runScript(bridge.port, vault, "07.08.2026");
    assert.equal(run.code, 1);
    assert.match(run.stderr, /Usage: telegram-daily\.ts/);
    assert.equal(
      bridge.calls.length,
      0,
      "a malformed date must not reach the bridge",
    );
  } finally {
    await bridge.close();
  }
});
