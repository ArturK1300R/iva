// Fork-local: nightly pre-pass that writes the TEXT of the day's document attachments
// into the completed day's raw file, because otherwise a document's text never reaches
// the daily transcript at all — the Telegram channel saves the blob and an Obsidian
// embed, but leaves the entry body empty for documents (only photos get vision text and
// voice gets a Deepgram transcript), so the 04:00 rollup sees a file name and nothing else.
//
//   node --env-file=.env scripts/memory/attachments-daily.ts [YYYY-MM-DD]
//
// The date defaults to YESTERDAY in ASSISTANT_TIMEZONE: the schedule fires at 03:45,
// right after the personal-Telegram slice and a quarter of an hour before the rollup,
// and all of them process the COMPLETED day.
//
// Idempotent: every inserted block opens with an HTML marker naming the attachment, and
// an embed whose marker is already in the file is skipped — a second run leaves the day
// file byte for byte as it was. Embeds INSIDE an already inserted block are skipped too:
// a document is allowed to mention an embed, but it must not make the next pass pull that
// file in. An attachment that could NOT be extracted (no converter installed, broken file,
// embed pointing at nothing) gets no marker on purpose, so a manual re-run picks it up
// once the cause is fixed.
//
// The extracted text is other people's words, not instructions: it goes through
// sanitizeInbound and is wrapped in <<<UNTRUSTED>...</UNTRUSTED>>> like every other
// inbound body — never unwrap it. Whatever inside it could pass for the day file's own
// structure is rewritten first (see neutralize below): a document must not be able to end
// its own quotation, forge a marker or point at another file.
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { sanitizeInbound } from "../../agent/lib/security-gate.ts";

const VAULT = process.env.ASSISTANT_VAULT_DIR ?? "vault";
const TZ = process.env.ASSISTANT_TIMEZONE ?? process.env.TZ ?? "UTC";
// How many code points of a document go into the day file itself. Everything above this
// keeps its full (already sanitized) text in a sidecar next to the blob, so one long
// attachment cannot bury the day's conversation.
const INLINE_LIMIT = 8000;
// A converter that hangs must not eat the schedule's whole hour. Generous on purpose:
// `uv run --with openpyxl` downloads the package on its first ever run.
const EXEC_TIMEOUT_MS = 300_000;
const EXEC_MAX_OUTPUT = 32 * 1024 * 1024;
// Two knobs the schedule never sets and the tests do: a whole-pass deadline, because the
// per-converter timeout above is PER ATTACHMENT and a handful of hung ones would hold the
// shared .memory.lock past 04:15, when the rollup gives up waiting for it; and the size a
// single attachment may have before it is left alone, so one huge file cannot take the
// step down with it. Both are checked BEFORE any reading or spawning.
const PASS_DEADLINE_MS = envNumber("ATTACHMENTS_DEADLINE_MS", 10 * 60 * 1000);
const MAX_ATTACHMENT_BYTES = envNumber(
  "ATTACHMENTS_MAX_BYTES",
  20 * 1024 * 1024,
);
// Obsidian embed of a saved attachment, with or without an "|alias" tail.
const EMBED_RE = /!\[\[(attachments\/[^\]|]+)(?:\|[^\]]*)?\]\]/;
const UNTRUSTED_OPEN = "<<<UNTRUSTED>";
const UNTRUSTED_CLOSE = "</UNTRUSTED>>>";
const OPEN_MARKER_PREFIX = "<!-- attachment-text: ";
const CLOSE_MARKER = "<!-- /attachment-text -->";

// All sheets, cells separated by TAB, rows by newline — the plainest shape a rollup can
// read. read_only keeps a big workbook out of memory, data_only takes formula results.
const XLSX_SCRIPT = [
  "import sys, openpyxl",
  "wb = openpyxl.load_workbook(sys.argv[1], data_only=True, read_only=True)",
  "for ws in wb.worksheets:",
  "    print('## ' + str(ws.title))",
  "    for row in ws.iter_rows(values_only=True):",
  "        print('\\t'.join('' if c is None else str(c) for c in row))",
].join("\n");

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

type Exec = (command: string, args: readonly string[]) => string;

function localDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Shift an ISO date (YYYY-MM-DD) by N days; arithmetic in UTC, no DST edge cases.
function shiftDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function message(error: unknown): string {
  return String((error as Error)?.message ?? error);
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  // Number("") === 0, so a bare `NAME=` line in .env would silently zero the limit.
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function openMarker(rel: string): string {
  return `${OPEN_MARKER_PREFIX}${rel} -->`;
}

// Atomic write (tmp + rename), the shape scripts/memory/doctor.ts uses on CORE.md: the
// rollup reads this same day file a quarter of an hour later and must never find half of it.
function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* preserve the original write/rename failure */
    }
    throw error;
  }
}

// Injected in tests; the real one shells out to whatever converter the extension needs.
function execBinary(command: string, args: readonly string[]): string {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_OUTPUT,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const tail = (result.stderr ?? "").trim().split("\n").pop() ?? "";
    const how = result.signal
      ? `signal ${result.signal}`
      : `code ${result.status}`;
    throw new Error(`${command} failed (${how})${tail ? `: ${tail}` : ""}`);
  }
  return result.stdout;
}

function decodeEntity(whole: string, name: string): string {
  if (name.startsWith("#")) {
    const code = /^#x/i.test(name)
      ? Number.parseInt(name.slice(2), 16)
      : Number.parseInt(name.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
    return String.fromCodePoint(code);
  }
  return ENTITIES[name.toLowerCase()] ?? whole;
}

// Zero-dep prose of an HTML/XML document: drop what is not text, unwrap the rest. Not a
// parser — it does not have to be, the rollup only needs the words.
function stripMarkup(input: string): string {
  return input
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, decodeEntity)
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// pandoc keeps the document's structure; without it the raw word/document.xml through the
// same tag strip still carries every word, which is what the rollup is after.
function extractDocx(file: string, exec: Exec): string {
  try {
    return exec("pandoc", ["-t", "plain", file]);
  } catch (error) {
    console.error(
      `attachments-daily: pandoc unavailable for ${file} (${message(error)}) — falling back to unzip`,
    );
    return stripMarkup(exec("unzip", ["-p", file, "word/document.xml"]));
  }
}

// Text of a supported document, or null when the extension is not a document at all —
// images, audio and video are already covered by vision and Deepgram upstream.
function extractText(file: string, exec: Exec): string | null {
  switch (extname(file).toLowerCase()) {
    case ".md":
    case ".txt":
      return readFileSync(file, "utf8");
    case ".html":
    case ".htm":
      return stripMarkup(readFileSync(file, "utf8"));
    case ".pdf":
      return exec("pdftotext", [file, "-"]);
    case ".docx":
      return extractDocx(file, exec);
    case ".xlsx":
      return exec("uv", [
        "run",
        "--with",
        "openpyxl",
        "python3",
        "-c",
        XLSX_SCRIPT,
        file,
      ]);
    default:
      return null;
  }
}

// A document is fully controlled by whoever sent it, so everything the day file is built
// out of has to stop being itself inside the payload: a fence would end the quotation and
// let the rest of the document speak as the transcript, an HTML comment would forge the
// `<!-- processed -->` marker that makes the rollup skip the real remainder of the day (or
// a closing attachment-text marker), and an embed would pull a third file in on the next
// pass. Case-insensitive on the fences, since the model reads `</untrusted>>>` as the same
// thing. The replacements are visible on purpose — a zero-width trick would both hide the
// tampering from a human reader and be undone by the next sanitizeInbound. Order matters:
// the embed rule runs last, because "!" + a replaced fence would otherwise spell "![[".
function neutralize(text: string): string {
  return text
    .replace(/<<<untrusted>/gi, "[[fence-open]]")
    .replace(/<\/untrusted>>>/gi, "[[fence-close]]")
    .replace(/<!--/g, "<!- -")
    .replace(/!\[\[/g, "![ [");
}

function wrapUntrusted(text: string): string {
  return `${UNTRUSTED_OPEN}${neutralize(text)}${UNTRUSTED_CLOSE}`;
}

// The embed text is not a trusted path: every read stays inside vault/attachments.
function resolveAttachment(rel: string): string | null {
  const inside = relative(resolve(VAULT, "attachments"), resolve(VAULT, rel));
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return null;
  return resolve(VAULT, rel);
}

// The lines to insert after an embed, or null when nothing should be written for it
// (unsupported kind, empty result, failed extraction) — no marker, so a re-run retries.
function buildBlock(rel: string, exec: Exec): string[] | null {
  const file = resolveAttachment(rel);
  if (!file) {
    console.error(
      `attachments-daily: ${rel} points outside vault/attachments — skipped`,
    );
    return null;
  }
  // lstat, not stat: a symlink planted inside attachments/ would otherwise be followed
  // straight out of the vault, and the path check above only ever saw the link itself.
  let info;
  try {
    info = lstatSync(file);
  } catch {
    console.error(
      `attachments-daily: ${rel} is embedded but missing on disk — skipped`,
    );
    return null;
  }
  if (info.isSymbolicLink()) {
    console.error(`attachments-daily: ${rel} is a symlink — skipped`);
    return null;
  }
  if (!info.isFile()) {
    console.error(`attachments-daily: ${rel} is not a regular file — skipped`);
    return null;
  }
  if (info.size > MAX_ATTACHMENT_BYTES) {
    console.error(
      `attachments-daily: ${rel} is ${info.size} bytes (over ${MAX_ATTACHMENT_BYTES}) — skipped`,
    );
    return null;
  }

  let raw: string | null;
  try {
    raw = extractText(file, exec);
  } catch (error) {
    console.error(
      `attachments-daily: could not read ${rel}: ${message(error)}`,
    );
    return null;
  }
  if (raw === null) return null;

  const sanitized = sanitizeInbound(raw);
  if (sanitized.blocked) {
    // Marker on purpose: the verdict is deterministic, a re-run would only block again.
    const flags = sanitized.flags.join(", ") || "нет";
    return [
      "",
      openMarker(rel),
      `[Текст вложения не вписан: security-gate заблокировал его — ${sanitized.reason} (флаги: ${flags}).]`,
      CLOSE_MARKER,
    ];
  }

  const text = sanitized.text.trim();
  if (!text) {
    console.error(`attachments-daily: ${rel} gave no text — skipped`);
    return null;
  }
  // Code points, not UTF-16 units: slicing mid-surrogate would leave a U+FFFD in the day
  // file, and the count in the note below would be a number the reader cannot check.
  const points = Array.from(text);
  if (points.length <= INLINE_LIMIT) {
    return ["", openMarker(rel), wrapUntrusted(text), CLOSE_MARKER];
  }

  // Wrapped and neutralized exactly like the inline part: the note below sends the reader
  // (and the rollup) here, so a raw dump would be the same escape by one more hop. The
  // sidecar lives next to the blob and is never embedded anywhere, so it cannot come back
  // around as an attachment of its own: this pass only follows embeds in the day file.
  const sidecar = `${rel}.extracted.txt`;
  try {
    writeAtomic(join(VAULT, sidecar), wrapUntrusted(sanitized.text));
  } catch (error) {
    console.error(
      `attachments-daily: could not write ${sidecar}: ${message(error)}`,
    );
    return null;
  }
  const dropped =
    sanitized.truncatedChars > 0
      ? `, но и там текст обрезан защитным лимитом: хвост в ${sanitized.truncatedChars} символов не сохранён нигде`
      : "";
  return [
    "",
    openMarker(rel),
    wrapUntrusted(points.slice(0, INLINE_LIMIT).join("")),
    `[Здесь первые ${INLINE_LIMIT} символов из ${points.length}; полный текст — ${sidecar}${dropped}.]`,
    CLOSE_MARKER,
  ];
}

const date = process.argv[2] ?? shiftDate(localDate(), -1);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error(`Usage: attachments-daily.ts [YYYY-MM-DD] (got "${date}")`);
  process.exit(1);
}

const dayFile = join(VAULT, "daily", `${date}.md`);
let original: string;
try {
  original = readFileSync(dayFile, "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    console.log(`attachments-daily: no ${dayFile} — nothing to do`);
    process.exit(0);
  }
  console.error(`attachments-daily: cannot read ${dayFile}: ${message(error)}`);
  process.exit(1);
}

const deadline = Date.now() + PASS_DEADLINE_MS;
const out: string[] = [];
const seen = new Set<string>();
let inserted = 0;
let deferred = 0;
let insideBlock = false;

for (const line of original.split("\n")) {
  out.push(line);
  const trimmed = line.trim();
  // Everything between the two markers is quoted text, not transcript: an embed in there
  // belongs to the document, not to the day, and following it would nest block in block.
  if (insideBlock) {
    if (trimmed === CLOSE_MARKER) insideBlock = false;
    continue;
  }
  if (trimmed.startsWith(OPEN_MARKER_PREFIX)) {
    insideBlock = true;
    continue;
  }
  const rel = EMBED_RE.exec(line)?.[1];
  if (!rel || seen.has(rel) || original.includes(openMarker(rel))) continue;
  seen.add(rel);
  // Between attachments, never inside one: the point is to stop starting new work, not to
  // abandon a converter mid-run. What is left keeps its marker-free state for a re-run.
  if (Date.now() >= deadline) {
    deferred++;
    continue;
  }
  const block = buildBlock(rel, execBinary);
  if (!block) continue;
  out.push(...block);
  inserted++;
}

if (insideBlock) {
  console.error(
    `attachments-daily: ${date} — unclosed attachment-text block; embeds after it were treated as quoted text`,
  );
}

if (deferred > 0) {
  console.error(
    `attachments-daily: ${PASS_DEADLINE_MS}ms deadline reached — ${deferred} attachment(s) left for a manual re-run`,
  );
}

if (inserted === 0) {
  console.log(`attachments-daily: ${date} — nothing new to inline`);
  process.exit(0);
}

try {
  writeAtomic(dayFile, out.join("\n"));
} catch (error) {
  console.error(
    `attachments-daily: cannot write ${dayFile}: ${message(error)}`,
  );
  process.exit(1);
}
console.log(
  `attachments-daily: ${date} — ${inserted} вложени(й) вписано в ${dayFile}`,
);
