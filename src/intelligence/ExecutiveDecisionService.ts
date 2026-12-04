import { normalizeMemoryKey, type AegisMemoryService } from "./AegisMemoryService";
import type { ExecutiveDecision, MemoryConflict, MemoryRecord } from "./types";

function parseDecisionRecord(rec: MemoryRecord): ExecutiveDecision {
  try {
    const parsed = JSON.parse(rec.value) as Partial<ExecutiveDecision>;
    if (parsed && typeof parsed === "object" && typeof parsed.title === "string") {
      return {
        id: rec.id,
        title: parsed.title,
        context: parsed.context ?? "",
        chosenDirection: parsed.chosenDirection ?? rec.summary,
        alternativesConsidered: Array.isArray(parsed.alternativesConsidered)
          ? parsed.alternativesConsidered
          : [],
        reasoningSummary: parsed.reasoningSummary ?? "",
        dateRecorded: parsed.dateRecorded ?? rec.createdAt,
        relatedProject: parsed.relatedProject,
        confirmed: parsed.confirmed ?? rec.confidence === "confirmed",
      };
    }
  } catch {
    // Legacy plain-text decision record
  }

  return {
    id: rec.id,
    title: rec.key,
    context: "",
    chosenDirection: rec.value,
    alternativesConsidered: [],
    reasoningSummary: "",
    dateRecorded: rec.createdAt,
    relatedProject: undefined,
    confirmed: rec.confidence === "confirmed",
  };
}

export class ExecutiveDecisionService {
  private memory: AegisMemoryService;

  constructor(memory: AegisMemoryService) {
    this.memory = memory;
  }

  public async listDecisions(): Promise<ExecutiveDecision[]> {
    await this.memory.init();
    return this.memory.getByCategory("decisions").map(parseDecisionRecord);
  }

  public async recordDecision(input: {
    title: string;
    context?: string;
    chosenDirection: string;
    alternativesConsidered?: string[];
    reasoningSummary?: string;
    relatedProject?: string;
    confirmed?: boolean;
    forceOverwrite?: boolean;
    source?: string;
  }): Promise<{ decision?: ExecutiveDecision; conflict?: MemoryConflict }> {
    await this.memory.init();
    const norm = normalizeMemoryKey(input.title.slice(0, 48)) || "decision";
    const id = `decisions:${norm}`;

    const existingRec = this.memory.getById(id);
    if (existingRec && !input.forceOverwrite) {
      const existing = parseDecisionRecord(existingRec);
      if (
        existing.confirmed &&
        existing.chosenDirection.trim().toLowerCase() !==
          input.chosenDirection.trim().toLowerCase()
      ) {
        return {
          conflict: {
            recordId: id,
            category: "decisions",
            key: existing.title,
            existingValue: existing.chosenDirection,
            incomingValue: input.chosenDirection,
            existingUpdatedAt: existingRec.updatedAt,
          },
        };
      }
    }

    const decision: ExecutiveDecision = {
      id,
      title: input.title.trim(),
      context: input.context?.trim() ?? "",
      chosenDirection: input.chosenDirection.trim(),
      alternativesConsidered: input.alternativesConsidered ?? [],
      reasoningSummary: input.reasoningSummary?.trim() ?? "",
      dateRecorded: new Date().toISOString(),
      relatedProject: input.relatedProject,
      confirmed: input.confirmed ?? true,
    };

    const summary = `Decision "${decision.title}": ${decision.chosenDirection}${decision.relatedProject ? ` [project: ${decision.relatedProject}]` : ""}`;

    const res = await this.memory.upsertMemory({
      id: decision.id,
      category: "decisions",
      key: decision.title,
      value: JSON.stringify(decision),
      summary,
      confidence: decision.confirmed ? "confirmed" : "pending_clarification",
      source: input.source ?? "executive_decision_service",
      tags: [
        "decision",
        ...(decision.relatedProject
          ? [normalizeMemoryKey(decision.relatedProject)]
          : []),
      ],
      forceOverwrite: true,
    });

    if (!res.record) {
      throw new Error(`Failed to persist decision "${decision.title}".`);
    }
    return { decision: parseDecisionRecord(res.record) };
  }
}
