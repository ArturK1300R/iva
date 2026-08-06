// One-way projection from Todoist (source of truth) into data/tasks.json.
// Safe to run from systemd/cron; it never creates, completes or deletes Todoist tasks.
import { join } from "node:path";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "../agent/lib/json-store.ts";
import {
  listActiveTasks,
  localPriority,
  type TodoistTask,
} from "../agent/lib/todoist.ts";

const DATA_DIR = process.env.ASSISTANT_DATA_DIR ?? "data";
const FILE = join(DATA_DIR, "tasks.json");
const LOCK = `${FILE}.lock`;

type Task = {
  id: number;
  text: string;
  priority: "low" | "med" | "high";
  due: string | null;
  done: boolean;
  createdAt: string;
  todoistId?: string;
  completedAt?: string | null;
};

const map = (task: TodoistTask, id: number): Task => ({
  id,
  text: task.content,
  priority: localPriority(task.priority),
  due: task.due?.string ?? task.due?.date ?? null,
  done: false,
  createdAt: task.added_at ?? new Date().toISOString(),
  todoistId: task.id,
  completedAt: null,
});

const token = await acquireLock(LOCK);
try {
  const local = await loadJsonStrict<Task[]>(FILE, []);
  const remote = await listActiveTasks();
  const active = new Set(remote.map((task) => task.id));
  const byRemote = new Map(
    local
      .filter((task) => task.todoistId)
      .map((task) => [task.todoistId!, task]),
  );
  let nextId = local.reduce((max, task) => Math.max(max, task.id), 0) + 1;
  for (const task of remote) {
    const current = byRemote.get(task.id);
    if (current) Object.assign(current, map(task, current.id));
    else local.push(map(task, nextId++));
  }
  for (const task of local) {
    if (task.todoistId && !task.done && !active.has(task.todoistId)) {
      task.done = true;
      task.completedAt ??= new Date().toISOString();
    }
  }
  await saveJsonAtomic(FILE, local);
  console.log(
    `Todoist sync: ${remote.length} active tasks, ${local.length} local mappings`,
  );
} finally {
  releaseLock(LOCK, token);
}
