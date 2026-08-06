import { randomUUID } from "node:crypto";

const API_BASE =
  process.env.TODOIST_API_BASE_URL ?? "https://api.todoist.com/api/v1";
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 100;

export interface TodoistDue {
  date: string;
  string?: string;
  lang?: string;
  is_recurring?: boolean;
  timezone?: string | null;
}

export interface TodoistTask {
  id: string;
  content: string;
  description?: string;
  project_id: string;
  priority: number;
  due: TodoistDue | null;
  labels?: string[];
  checked?: boolean;
  completed_at?: string | null;
  is_deleted?: boolean;
  added_at?: string;
}

type Page<T> =
  { results?: T[]; items?: T[]; next_cursor?: string | null } | T[];

function token(): string {
  const value = process.env.TODOIST_API_TOKEN?.trim();
  if (!value) throw new Error("TODOIST_API_TOKEN не настроен");
  return value;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token()}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      if (response.status === 401) {
        throw new Error(
          "Todoist: токен недействителен — перевыпусти его и обнови TODOIST_API_TOKEN",
        );
      }
      throw new Error(
        `Todoist API ${response.status}: ${body || response.statusText}`,
      );
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  } catch (error) {
    if ((error as Error).name === "AbortError")
      throw new Error("Todoist API: превышено время ожидания", {
        cause: error,
      });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function paginated<T>(
  path: string,
  listKey: "results" | "items" = "results",
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const suffix: string = cursor
      ? `${separator}cursor=${encodeURIComponent(cursor)}`
      : "";
    const data: Page<T> = await request<Page<T>>(`${path}${suffix}`);
    if (Array.isArray(data)) return [...all, ...data];
    const items = data[listKey] ?? [];
    all.push(...items);
    cursor = data.next_cursor ?? null;
    if (!cursor) return all;
  }
  throw new Error("Todoist API: превышен лимит страниц");
}

export async function listActiveTasks(): Promise<TodoistTask[]> {
  return paginated<TodoistTask>("/tasks?limit=200");
}

export interface TodoistProject {
  id: string;
  name: string;
}

export async function listProjects(): Promise<TodoistProject[]> {
  return paginated<TodoistProject>("/projects?limit=200");
}

export async function listCompletedTasks(
  since: string,
  until: string,
): Promise<TodoistTask[]> {
  return paginated<TodoistTask>(
    `/tasks/completed/by_completion_date?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&limit=200`,
    "items",
  );
}

// priority — число самого Todoist (1…4). Перевод из нашего low/med/high делает
// todoist-projection: клиент остаётся чистым транспортом и не знает наших понятий.
export async function createTask(input: {
  content: string;
  priority: number;
  dueString?: string | null;
  projectId?: string | null;
}): Promise<TodoistTask> {
  const body: Record<string, unknown> = {
    content: input.content,
    priority: input.priority,
  };
  if (input.dueString) body.due_string = input.dueString;
  if (input.projectId) body.project_id = input.projectId;
  return request<TodoistTask>("/tasks", {
    method: "POST",
    headers: { "X-Request-Id": randomUUID() },
    body: JSON.stringify(body),
  });
}

export async function updateTask(
  id: string,
  input: { content?: string; priority?: number; dueString?: string | null },
): Promise<TodoistTask> {
  const body: Record<string, unknown> = {};
  if (input.content !== undefined) body.content = input.content;
  if (input.priority !== undefined) body.priority = input.priority;
  if (input.dueString !== undefined)
    body.due_string = input.dueString ?? "no date";
  return request<TodoistTask>(`/tasks/${encodeURIComponent(id)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function closeTask(id: string): Promise<void> {
  await request<void>(`/tasks/${encodeURIComponent(id)}/close`, {
    method: "POST",
  });
}

export async function deleteTask(id: string): Promise<void> {
  await request<void>(`/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
}
