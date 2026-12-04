import { normalizeMemoryKey, type AegisMemoryService } from "./AegisMemoryService";
import type { ExecutiveGoal, MemoryRecord } from "./types";

function parseGoalRecord(rec: MemoryRecord): ExecutiveGoal {
  try {
    const parsed = JSON.parse(rec.value) as Partial<ExecutiveGoal>;
    if (parsed && typeof parsed === "object" && typeof parsed.title === "string") {
      return {
        id: rec.id,
        title: parsed.title,
        description: parsed.description ?? rec.summary,
        category: parsed.category ?? "unknown",
        targetOutcome: parsed.targetOutcome ?? parsed.description ?? "",
        targetDate: parsed.targetDate,
        progressStatus: parsed.progressStatus ?? "active",
        relatedProjects: Array.isArray(parsed.relatedProjects)
          ? parsed.relatedProjects
          : [],
        updatedAt: rec.updatedAt,
      };
    }
  } catch {
    // Legacy plain-text goal record
  }

  return {
    id: rec.id,
    title: rec.key.replace(/_/g, " "),
    description: rec.value,
    category: /long/i.test(rec.key) ? "long_term" : "unknown",
    targetOutcome: rec.value,
    targetDate: undefined,
    progressStatus: "active",
    relatedProjects: [],
    updatedAt: rec.updatedAt,
  };
}

export class ExecutiveGoalService {
  private memory: AegisMemoryService;

  constructor(memory: AegisMemoryService) {
    this.memory = memory;
  }

  public async listGoals(): Promise<ExecutiveGoal[]> {
    await this.memory.init();
    return this.memory.getByCategory("goals").map(parseGoalRecord);
  }

  public async createOrUpdateGoal(input: {
    title: string;
    description?: string;
    category?: "short_term" | "long_term" | "unknown";
    targetOutcome?: string;
    targetDate?: string;
    progressStatus?: string;
    relatedProjects?: string[];
    source?: string;
  }): Promise<ExecutiveGoal> {
    const norm = normalizeMemoryKey(input.title) || "goal";
    const id = `goals:${norm}`;
    const existingRec = this.memory.getById(id);
    const existing = existingRec ? parseGoalRecord(existingRec) : null;

    const goal: ExecutiveGoal = {
      id,
      title: existing?.title ?? input.title.trim(),
      description: input.description ?? existing?.description ?? input.title.trim(),
      category: input.category ?? existing?.category ?? "unknown",
      targetOutcome: input.targetOutcome ?? existing?.targetOutcome ?? input.title.trim(),
      targetDate: input.targetDate ?? existing?.targetDate,
      progressStatus: input.progressStatus ?? existing?.progressStatus ?? "active",
      relatedProjects: input.relatedProjects ?? existing?.relatedProjects ?? [],
      updatedAt: new Date().toISOString(),
    };

    const summary = `Goal "${goal.title}" [${goal.category}, ${goal.progressStatus}${goal.targetDate ? `, target: ${goal.targetDate}` : ""}]`;

    const res = await this.memory.upsertMemory({
      id: goal.id,
      category: "goals",
      key: goal.title,
      value: JSON.stringify(goal),
      summary,
      confidence: "confirmed",
      source: input.source ?? "executive_goal_service",
      tags: ["goal", goal.category],
      forceOverwrite: true,
    });
    if (!res.record) {
      throw new Error(`Failed to persist goal "${goal.title}".`);
    }
    return parseGoalRecord(res.record);
  }
}
