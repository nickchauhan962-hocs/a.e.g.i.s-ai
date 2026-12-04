import { normalizeMemoryKey, type AegisMemoryService } from "./AegisMemoryService";
import type {
  ExecutivePriority,
  ExecutiveProject,
  MemoryRecord,
  ProjectMilestone,
  ProjectStatus,
} from "./types";

function parseProjectRecord(rec: MemoryRecord): ExecutiveProject {
  try {
    const parsed = JSON.parse(rec.value) as Partial<ExecutiveProject>;
    if (parsed && typeof parsed === "object" && typeof parsed.name === "string") {
      return {
        id: rec.id,
        name: parsed.name,
        description: parsed.description ?? rec.summary,
        objective: parsed.objective ?? "",
        status: parsed.status ?? "active",
        priority: parsed.priority ?? "unknown",
        startDate: parsed.startDate,
        targetDate: parsed.targetDate,
        milestones: Array.isArray(parsed.milestones) ? parsed.milestones : [],
        relatedDecisions: Array.isArray(parsed.relatedDecisions)
          ? parsed.relatedDecisions
          : [],
        outstandingBlockers: Array.isArray(parsed.outstandingBlockers)
          ? parsed.outstandingBlockers
          : [],
        updatedAt: rec.updatedAt,
      };
    }
  } catch {
    // Legacy plain-text project record
  }

  return {
    id: rec.id,
    name: rec.key,
    description: rec.value,
    objective: rec.value,
    status: "active",
    priority: "unknown",
    startDate: rec.createdAt.slice(0, 10),
    targetDate: undefined,
    milestones: [],
    relatedDecisions: [],
    outstandingBlockers: [],
    updatedAt: rec.updatedAt,
  };
}

export class ExecutiveProjectService {
  private memory: AegisMemoryService;

  constructor(memory: AegisMemoryService) {
    this.memory = memory;
  }

  public async listProjects(): Promise<ExecutiveProject[]> {
    await this.memory.init();
    return this.memory.getByCategory("projects").map(parseProjectRecord);
  }

  public async findProjectByName(nameOrQuery: string): Promise<ExecutiveProject | null> {
    const projects = await this.listProjects();
    const targetNorm = normalizeMemoryKey(nameOrQuery);
    const lower = nameOrQuery.toLowerCase();

    for (const p of projects) {
      if (
        normalizeMemoryKey(p.name) === targetNorm ||
        p.name.toLowerCase() === lower ||
        lower.includes(p.name.toLowerCase()) ||
        p.name.toLowerCase().includes(lower)
      ) {
        return p;
      }
    }
    return null;
  }

  public async createOrUpdateProject(input: {
    name: string;
    description?: string;
    objective?: string;
    status?: ProjectStatus;
    priority?: ExecutivePriority;
    startDate?: string;
    targetDate?: string;
    milestones?: ProjectMilestone[];
    source?: string;
  }): Promise<{ project: ExecutiveProject; created: boolean }> {
    const existing = await this.findProjectByName(input.name);
    const norm = normalizeMemoryKey(input.name) || "project";
    const id = existing?.id ?? `projects:${norm}`;

    const merged: ExecutiveProject = {
      id,
      name: existing?.name ?? input.name.trim(),
      description: input.description ?? existing?.description ?? input.name.trim(),
      objective: input.objective ?? existing?.objective ?? "",
      status: input.status ?? existing?.status ?? "active",
      priority: input.priority ?? existing?.priority ?? "unknown",
      startDate: input.startDate ?? existing?.startDate ?? new Date().toISOString().slice(0, 10),
      targetDate: input.targetDate ?? existing?.targetDate,
      milestones: input.milestones ?? existing?.milestones ?? [],
      relatedDecisions: existing?.relatedDecisions ?? [],
      outstandingBlockers: existing?.outstandingBlockers ?? [],
      updatedAt: new Date().toISOString(),
    };

    const summary = `Project ${merged.name} [status: ${merged.status}, priority: ${merged.priority}${merged.targetDate ? `, target: ${merged.targetDate}` : ""}] — ${merged.description}`;

    const res = await this.memory.upsertMemory({
      id: merged.id,
      category: "projects",
      key: merged.name,
      value: JSON.stringify(merged),
      summary,
      confidence: "confirmed",
      source: input.source ?? "executive_project_service",
      tags: ["project", normalizeMemoryKey(merged.name)],
      forceOverwrite: true,
    });

    if (!res.record) {
      throw new Error(`Failed to persist project "${merged.name}".`);
    }

    return { project: parseProjectRecord(res.record), created: !existing };
  }

  public async updateStatus(
    projectName: string,
    status: ProjectStatus
  ): Promise<ExecutiveProject | null> {
    const existing = await this.findProjectByName(projectName);
    if (!existing) return null;
    const { project } = await this.createOrUpdateProject({
      name: existing.name,
      status,
    });
    return project;
  }

  public async completeMilestone(
    projectName: string,
    milestoneTitle: string
  ): Promise<{ project: ExecutiveProject; milestone: ProjectMilestone } | null> {
    const existing = await this.findProjectByName(projectName);
    if (!existing) return null;

    const lower = milestoneTitle.toLowerCase();
    const now = new Date().toISOString();
    const milestones = [...existing.milestones];
    const idx = milestones.findIndex(
      (m) =>
        m.title.toLowerCase() === lower ||
        m.title.toLowerCase().includes(lower) ||
        lower.includes(m.title.toLowerCase())
    );

    let updated: ProjectMilestone;
    if (idx >= 0) {
      updated = { ...milestones[idx], completed: true, completedAt: now };
      milestones[idx] = updated;
    } else {
      updated = { title: milestoneTitle.trim(), completed: true, completedAt: now };
      milestones.push(updated);
    }

    const { project } = await this.createOrUpdateProject({
      name: existing.name,
      milestones,
    });
    return { project, milestone: updated };
  }
}
