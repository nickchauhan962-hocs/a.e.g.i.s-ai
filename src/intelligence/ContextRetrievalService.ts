import type { AegisMemoryService } from "./AegisMemoryService";
import type { OwnerProfileService } from "./OwnerProfileService";
import type {
  ContextPackage,
  IntentClassification,
  MemoryConflict,
  MemoryRecord,
} from "./types";

export class ContextRetrievalService {
  private memory: AegisMemoryService;
  private profileService: OwnerProfileService;

  constructor(memory: AegisMemoryService, profileService: OwnerProfileService) {
    this.memory = memory;
    this.profileService = profileService;
  }

  public async buildContextPackage(
    query: string,
    classification: IntentClassification,
    conflicts: MemoryConflict[] = [],
    maxMemories = 7
  ): Promise<ContextPackage> {
    await this.profileService.ensureSeeded();
    const profile = await this.profileService.getProfile();
    const ownerSummary = this.profileService.formatCompactOwnerSummary(profile);

    const candidates = new Map<string, MemoryRecord>();

    // Include category-targeted records when intent clearly points to one
    if (classification.targetsCategory) {
      for (const rec of this.memory
        .getByCategory(classification.targetsCategory)
        .slice(0, 4)) {
        candidates.set(rec.id, rec);
      }
    }

    // For strategic, problem-solving, or anaphoric queries, pull active projects, tasks, blockers & decisions
    if (
      classification.intent === "decision_support" ||
      classification.intent === "problem_solving" ||
      classification.intent === "memory_recall" ||
      classification.hasAnaphoricReference
    ) {
      for (const rec of this.memory.getByCategory("projects").slice(0, 3)) {
        candidates.set(rec.id, rec);
      }
      for (const rec of this.memory.getByCategory("tasks").slice(0, 3)) {
        candidates.set(rec.id, rec);
      }
      for (const rec of this.memory.getByCategory("blockers").slice(0, 2)) {
        candidates.set(rec.id, rec);
      }
      for (const rec of this.memory.getByCategory("decisions").slice(0, 2)) {
        candidates.set(rec.id, rec);
      }
      for (const rec of this.memory.getByCategory("goals").slice(0, 2)) {
        candidates.set(rec.id, rec);
      }
    }

    // Always include active constraints so guardrails stay respected
    for (const rec of this.memory.getByCategory("constraints").slice(0, 3)) {
      candidates.set(rec.id, rec);
    }

    // Relevance-ranked search across all durable + working memories
    const queryStr = [query, ...classification.keywords].join(" ").trim();
    for (const rec of this.memory.search(queryStr, maxMemories)) {
      if (rec.category !== "owner_profile") {
        candidates.set(rec.id, rec);
      }
    }

    const relevantMemories = Array.from(candidates.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, maxMemories);

    const activeWorkingContext = this.memory
      .getByCategory("working")
      .slice(0, 3)
      .map((r) => r.summary);

    const lines: string[] = [`OWNER PROFILE: ${ownerSummary}`];
    if (relevantMemories.length > 0) {
      lines.push("RELEVANT RETRIEVED MEMORY:");
      for (const m of relevantMemories) {
        lines.push(
          `- [${m.category.toUpperCase()} | ${m.confidence} | ${m.updatedAt.slice(0, 10)}] ${m.summary}`
        );
      }
    } else {
      lines.push(
        "RELEVANT RETRIEVED MEMORY: No additional matching records beyond the owner profile."
      );
    }

    if (activeWorkingContext.length > 0) {
      lines.push(`WORKING CONTEXT: ${activeWorkingContext.join(" ; ")}`);
    }

    if (conflicts.length > 0) {
      lines.push("UNRESOLVED MEMORY CONFLICTS (DO NOT OVERWRITE SILENTLY):");
      for (const c of conflicts) {
        lines.push(
          `- ${c.category}.${c.key}: confirmed="${c.existingValue}" vs incoming="${c.incomingValue}". Ask owner for clarification before updating.`
        );
      }
    }

    return {
      ownerSummary,
      relevantMemories,
      activeWorkingContext,
      conflicts,
      formattedContext: lines.join("\n"),
    };
  }
}
