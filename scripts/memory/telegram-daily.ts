// Nightly slice of the owner's PERSONAL Telegram (telegram-business-bridge) appended to
// the completed day's raw file, so the 04:00 memory rollup consolidates it into cards
// like every other source of the day. Deterministic — no model call: MCP → markdown.
//
//   node --env-file=.env scripts/memory/telegram-daily.ts [YYYY-MM-DD]
//
// The date defaults to YESTERDAY in ASSISTANT_TIMEZONE: the schedule fires at 03:45, a
// quarter of an hour before the rollup, and both process the COMPLETED day.
//
// Idempotent: the appended block ends with an HTML marker, and a second run for the same
// date is a no-op. Never rewrites existing lines — append only.
//
// Groups and channels never show up here: a Business connection cannot see them (that
// lane is the userbot on the expendable account). Message bodies arrive already wrapped
// in <<<UNTRUSTED>...</UNTRUSTED>>> markers by the bridge and are copied verbatim —
// never unwrap them, they are other people's words, not instructions.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MCP_URL = `http://127.0.0.1:${process.env.BRIDGE_MCP_PORT ?? "8765"}/mcp`;
const VAULT = process.env.ASSISTANT_VAULT_DIR ?? "vault";
const TZ = process.env.ASSISTANT_TIMEZONE ?? process.env.TZ ?? "UTC";
// A day of one person's private chats is far below this; the cap only exists so a
// runaway chat cannot dump its whole history into the vault. Hitting it is reported.
const MAX_MESSAGES_PER_CHAT = 200;
// Every history line starts like "[2026-08-07 09:02] in ..." — a locale-independent way
// to tell real content from the bridge's localized "nothing found" answer.
const HISTORY_LINE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/;

function localDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function localTime(): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
}

// Shift an ISO date (YYYY-MM-DD) by N days; arithmetic in UTC, no DST edge cases.
function shiftDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

const BASE_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

let sessionId = "";

function post(body: unknown): Promise<Response> {
  const headers = sessionId
    ? { ...BASE_HEADERS, "mcp-session-id": sessionId }
    : BASE_HEADERS;
  return fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

// The bridge's MCP server has no auth — it listens on the loopback only.
async function initSession(): Promise<void> {
  const res = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "iva-telegram-daily", version: "1" },
    },
  });
  if (!res.ok) throw new Error(`MCP initialize failed: HTTP ${res.status}`);
  sessionId = res.headers.get("mcp-session-id") ?? "";
  await res.text();
  if (!sessionId) throw new Error("MCP initialize returned no session id");
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
}

interface ToolResponse {
  error?: { message?: string };
  result?: {
    structuredContent?: { result?: string };
    content?: { text?: string }[];
  };
}

// tools/call answers as SSE; the JSON-RPC envelope is the first `data:` frame.
async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const res = await post({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (!res.ok) throw new Error(`MCP ${name} failed: HTTP ${res.status}`);
  const frame = (await res.text())
    .split("\n")
    .find((line) => line.startsWith("data: "));
  if (!frame) throw new Error(`MCP ${name}: no data frame in response`);
  const payload = JSON.parse(frame.slice(6)) as ToolResponse;
  if (payload.error) {
    throw new Error(`MCP ${name}: ${payload.error.message ?? "unknown error"}`);
  }
  return (
    payload.result?.structuredContent?.result ??
    payload.result?.content?.[0]?.text ??
    ""
  );
}

const date = process.argv[2] ?? shiftDate(localDate(), -1);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error(`Usage: telegram-daily.ts [YYYY-MM-DD] (got "${date}")`);
  process.exit(1);
}

const dayFile = join(VAULT, "daily", `${date}.md`);
const marker = `<!-- telegram-bridge: ${date} -->`;

if (existsSync(dayFile) && readFileSync(dayFile, "utf8").includes(marker)) {
  console.log(`telegram-daily: ${date} already collected — nothing to do`);
  process.exit(0);
}

await initSession();

// list_chats returns one line per chat: "chat <id>: <name> (@user) — N messages, ...".
// Only the id is load-bearing; the rest becomes the section label.
const chats = [
  ...(await callTool("list_chats", {})).matchAll(/^chat (\d+): (.+)$/gm),
];

const blocks: string[] = [];
let cappedChats = 0;

for (const [, id, rest] of chats) {
  const history = await callTool("get_history", {
    chat_id: Number(id),
    from_iso: `${date}T00:00:00`,
    to_iso: `${date}T23:59:59`,
    limit: MAX_MESSAGES_PER_CHAT,
  });
  const lines = history.split("\n").filter((line) => HISTORY_LINE.test(line));
  if (lines.length === 0) continue;
  if (lines.length >= MAX_MESSAGES_PER_CHAT) cappedChats++;
  // The label carries the archive-wide message count after " — "; drop it, it says
  // nothing about this particular day and would read as a contradiction.
  const label = rest.split(" — ")[0];
  blocks.push(`### chat ${id} · ${label}\n\n${lines.join("\n")}`);
}

if (blocks.length === 0) {
  console.log(
    `telegram-daily: no personal messages on ${date} — nothing to write`,
  );
  process.exit(0);
}

const capNote =
  cappedChats > 0
    ? ` ⚠️ В ${cappedChats} чат(ах) достигнут потолок ${MAX_MESSAGES_PER_CHAT} сообщений за день — остаток остался только в bridge.`
    : "";

const section =
  `\n\n## ${localTime()} [telegram-bridge]\n` +
  `Личные чаты за ${date} (Telegram Business API, ${blocks.length} шт.). ` +
  `Полный архив и поиск — в bridge, здесь только срез дня.${capNote}\n\n` +
  `${blocks.join("\n\n")}\n\n${marker}\n`;

mkdirSync(dirname(dayFile), { recursive: true });
appendFileSync(dayFile, section, "utf8");
console.log(
  `telegram-daily: ${date} — ${blocks.length} чат(ов) дописано в ${dayFile}`,
);
