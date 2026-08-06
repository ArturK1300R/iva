// One-way projection from Todoist (source of truth) into data/tasks.json.
// Safe to run from systemd/cron; it never creates, completes or deletes Todoist tasks.
import { join } from "node:path";
import { acquireLock, loadJsonStrict, releaseLock, saveJsonAtomic } from "../agent/lib/json-store.ts";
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
  const next = project(migrate(await loadJsonStrict<unknown>(FILE, null)), active, null, now);
  await saveJsonAtomic(FILE, next);
  console.log(`Todoist sync: ${active.length} active tasks, ${next.tasks.length} local mappings`);
} finally {
  releaseLock(LOCK, token);
}
