import { normalizeMemoryKey, type AegisMemoryService } from "./AegisMemoryService";
import type { ExecutiveProjectService } from "./ExecutiveProjectService";
import type {
  ExecutivePriority,
  ExecutiveTask,
  MemoryRecord,
  TaskStatus,
} from "./types";

function parseTaskRecord(rec: MemoryRecord): ExecutiveTask | null {
  try {
    const parsed = JSON.parse(rec.value) as Partial<ExecutiveTask>;
    if (parsed && typeof parsed === "object" && typeof parsed.title === "string") {
      return {
        id: rec.id,
        title: parsed.title,
        description: parsed.description ?? parsed.title,
        projectId: parsed.projectId,
        projectName: parsed.projectName,
        priority: parsed.priority ?? "unknown",
        status: parsed.status ?? "pending",
        dueDate: parsed.dueDate,
        createdAt: parsed.createdAt ?? rec.createdAt,
        completedAt: parsed.completedAt,
        dependencies: Array.isArray(parsed.dependencies) ? parsed.dependencies : [],
        notes: parsed.notes ?? "",
      };
    }
  } catch {
    // Ignore invalid JSON
  }
  return null;
}

export class ExecutiveTaskService {
  private memory: AegisMemoryService;
  private projects: ExecutiveProjectService;

  constructor(memory: AegisMemoryService, projects: ExecutiveProjectService) {
    this.memory = memory;
    this.projects = projects;
  }

  public async listTasks(): Promise<ExecutiveTask[]> {
    await this.memory.init();
    const out: ExecutiveTask[] = [];
    for (const rec of this.memory.getByCategory("tasks")) {
      const parsed = parseTaskRecord(rec);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  public async createTask(input: {
    title: string;
    description?: string;
    projectName?: string;
    priority?: ExecutivePriority;
    dueDate?: string;
    dependencies?: string[];
    notes?: string;
    source?: string;
  }): Promise<{
    task?: ExecutiveTask;
    ambiguousProjects?: string[];
    alreadyExists?: boolean;
  }> {
    const cleanTitle = input.title.trim();
    if (!cleanTitle) {
      throw new Error("Task title cannot be empty.");
    }

    const existingTasks = await this.listTasks();
    const normTitle = normalizeMemoryKey(cleanTitle);
    const dup = existingTasks.find(
      (t) => normalizeMemoryKey(t.title) === normTitle && t.status !== "completed"
    );
    if (dup) {
      return { task: dup, alreadyExists: true };
    }

    let projectId: string | undefined;
    let resolvedProjectName: string | undefined;
    const allProjects = await this.projects.listProjects();

    if (input.projectName) {
      const match = await this.projects.findProjectByName(input.projectName);
      if (match) {
        projectId = match.id;
        resolvedProjectName = match.name;
      } else {
        resolvedProjectName = input.projectName.trim();
      }
    } else {
      // Check if the task title explicitly references one or multiple projects
      const lower = cleanTitle.toLowerCase();
      const matched = allProjects.filter((p) =>
        lower.includes(p.name.toLowerCase())
      );
      if (matched.length > 1) {
        return { ambiguousProjects: matched.map((m) => m.name) };
      }
      if (matched.length === 1) {
        projectId = matched[0].id;
        resolvedProjectName = matched[0].name;
      } else if (allProjects.length > 1 && /\b(the project|that project|this project)\b/i.test(cleanTitle)) {
        return { ambiguousProjects: allProjects.map((p) => p.name) };
      } else if (allProjects.length === 1) {
        projectId = allProjects[0].id;
        resolvedProjectName = allProjects[0].name;
      }
    }

    const now = new Date().toISOString();
    const id = `tasks:${normTitle}_${Date.now().toString(36)}`;
    const task: ExecutiveTask = {
      id,
      title: cleanTitle,
      description: input.description?.trim() ?? cleanTitle,
      projectId,
      projectName: resolvedProjectName,
      priority: input.priority ?? "unknown",
      status: "pending",
      dueDate: input.dueDate,
      createdAt: now,
      dependencies: input.dependencies ?? [],
      notes: input.notes ?? "",
    };

    const summary = `Task "${task.title}" [${task.status}, priority: ${task.priority}${task.projectName ? `, project: ${task.projectName}` : ""}${task.dueDate ? `, due: ${task.dueDate}` : ", due: unknown"}]`;

    const res = await this.memory.upsertMemory({
      id: task.id,
      category: "tasks",
      key: task.title,
      value: JSON.stringify(task),
      summary,
      confidence: "confirmed",
      source: input.source ?? "executive_task_service",
      tags: [
        "task",
        task.status,
        ...(task.projectName ? [normalizeMemoryKey(task.projectName)] : []),
      ],
      forceOverwrite: true,
    });

    if (!res.record) {
      throw new Error(`Failed to persist task "${task.title}".`);
    }
    const verified = this.memory.getById(res.record.id);
    if (!verified) {
      throw new Error(`Task write verification failed for "${task.title}".`);
    }

    return { task: parseTaskRecord(verified) ?? task };
  }

  public async findTask(query: string): Promise<ExecutiveTask | null> {
    const tasks = await this.listTasks();
    const q = query.trim().toLowerCase();
    const qNorm = normalizeMemoryKey(query);
    if (!q) return null;

    return (
      tasks.find((t) => normalizeMemoryKey(t.title) === qNorm) ??
      tasks.find(
        (t) =>
          t.title.toLowerCase().includes(q) || q.includes(t.title.toLowerCase())
      ) ??
      null
    );
  }

  public async updateTask(
    taskId: string,
    patch: Partial<
      Pick<
        ExecutiveTask,
        "status" | "priority" | "dueDate" | "description" | "notes" | "projectName" | "projectId"
      >
    >
  ): Promise<ExecutiveTask | null> {
    const existingRec = this.memory.getById(taskId);
    if (!existingRec) return null;
    const existing = parseTaskRecord(existingRec);
    if (!existing) return null;

    const nextStatus: TaskStatus = patch.status ?? existing.status;
    const updated: ExecutiveTask = {
      ...existing,
      ...patch,
      status: nextStatus,
      completedAt:
        nextStatus === "completed"
          ? existing.completedAt ?? new Date().toISOString()
          : undefined,
    };

    const summary = `Task "${updated.title}" [${updated.status}, priority: ${updated.priority}${updated.projectName ? `, project: ${updated.projectName}` : ""}${updated.dueDate ? `, due: ${updated.dueDate}` : ", due: unknown"}]`;

    const res = await this.memory.upsertMemory({
      id: updated.id,
      category: "tasks",
      key: updated.title,
      value: JSON.stringify(updated),
      summary,
      confidence: "confirmed",
      source: "executive_task_service",
      tags: [
        "task",
        updated.status,
        ...(updated.projectName ? [normalizeMemoryKey(updated.projectName)] : []),
      ],
      forceOverwrite: true,
    });

    if (!res.record) {
      throw new Error(`Failed to update task "${updated.title}".`);
    }
    return parseTaskRecord(res.record);
  }

  public async completeTask(query: string): Promise<ExecutiveTask | null> {
    const tasks = await this.listTasks();
    const pending = tasks.filter((t) => t.status !== "completed");
    if (
      /\b(that task|this task|latest task|current task)\b/i.test(query) &&
      pending.length === 1
    ) {
      return this.updateTask(pending[0].id, { status: "completed" });
    }
    const found = await this.findTask(query);
    if (!found) return null;
    return this.updateTask(found.id, { status: "completed" });
  }

  public async reopenTask(query: string): Promise<ExecutiveTask | null> {
    const found = await this.findTask(query);
    if (!found) return null;
    return this.updateTask(found.id, { status: "pending" });
  }

  public getOverdueTasks(tasks: ExecutiveTask[], todayIso = new Date().toISOString().slice(0, 10)): ExecutiveTask[] {
    return tasks.filter(
      (t) =>
        t.status !== "completed" &&
        typeof t.dueDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(t.dueDate) &&
        t.dueDate < todayIso
    );
  }

  public getTasksDueToday(tasks: ExecutiveTask[], todayIso = new Date().toISOString().slice(0, 10)): ExecutiveTask[] {
    return tasks.filter(
      (t) =>
        t.status !== "completed" &&
        typeof t.dueDate === "string" &&
        t.dueDate === todayIso
    );
  }

  public getTasksWithoutDueDate(tasks: ExecutiveTask[]): ExecutiveTask[] {
    return tasks.filter((t) => t.status !== "completed" && !t.dueDate);
  }
}
