// One-way projection from Todoist (source of truth) into data/tasks.json.
// Safe to run from systemd/cron; it never creates, completes or deletes Todoist tasks.
import { join } from "node:path";

const DATA_DIR = process.env.ASSISTANT_DATA_DIR ?? "data";
const FILE = join(DATA_DIR, "tasks.json");
const LOCK = `${FILE}.lock`;

// Без токена синхронизировать нечего — задачи живут в локальном JSON. Выходим тихо, а не
// падаем: таймер включается на всех установках, и падение каждые пять минут забило бы
// журнал и оставило юнит в failed у каждого, кто Todoist не пользуется.
if (!process.env.TODOIST_API_TOKEN?.trim()) {
  console.log("Todoist sync: TODOIST_API_TOKEN не настроен — пропускаю");
  process.exit(0);
}

// Авторское дерево (agent/) грузим здесь, а не в шапке: юнит стартует и на установке,
// где eve его ещё не собрал, и статический импорт уронил бы скрипт до проверки токена
// (scripts/authored-tree-guard.test.ts держит это правило для всех точек входа deploy/).
const { acquireLock, loadJsonStrict, releaseLock, saveJsonAtomic } =
  await import("../agent/lib/json-store.ts");
const { migrate, project } = await import("../agent/lib/todoist-projection.ts");
const { listActiveTasks } = await import("../agent/lib/todoist.ts");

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
