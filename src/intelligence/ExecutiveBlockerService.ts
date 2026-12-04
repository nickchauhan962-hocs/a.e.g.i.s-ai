import { normalizeMemoryKey, type AegisMemoryService } from "./AegisMemoryService";
import type { BlockerStatus, ExecutiveBlocker, MemoryRecord } from "./types";

function parseBlockerRecord(rec: MemoryRecord): ExecutiveBlocker | null {
  try {
    const parsed = JSON.parse(rec.value) as Partial<ExecutiveBlocker>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.description === "string"
    ) {
      return {
        id: rec.id,
        description: parsed.description,
        relatedProject: parsed.relatedProject,
        relatedTask: parsed.relatedTask,
        impact: parsed.impact ?? "unknown",
        status: parsed.status ?? "open",
        suggestedResolution: parsed.suggestedResolution,
        dateIdentified: parsed.dateIdentified ?? rec.createdAt,
      };
    }
  } catch {
    // Ignore malformed record
  }
  return null;
}

export class ExecutiveBlockerService {
  private memory: AegisMemoryService;

  constructor(memory: AegisMemoryService) {
    this.memory = memory;
  }

  public async listBlockers(statusFilter?: BlockerStatus): Promise<ExecutiveBlocker[]> {
    await this.memory.init();
    const out: ExecutiveBlocker[] = [];
    for (const rec of this.memory.getByCategory("blockers")) {
      const b = parseBlockerRecord(rec);
      if (b && (!statusFilter || b.status === statusFilter)) {
        out.push(b);
      }
    }
    return out;
  }

  public async recordBlocker(input: {
    description: string;
    relatedProject?: string;
    relatedTask?: string;
    impact?: string;
    suggestedResolution?: string;
    source?: string;
  }): Promise<{ blocker: ExecutiveBlocker; alreadyExists: boolean }> {
    const cleanDesc = input.description.trim();
    const existing = await this.listBlockers("open");
    const norm = normalizeMemoryKey(cleanDesc.slice(0, 48));
    const dup = existing.find(
      (b) => normalizeMemoryKey(b.description.slice(0, 48)) === norm
    );
    if (dup) {
      return { blocker: dup, alreadyExists: true };
    }

    const id = `blockers:${norm}_${Date.now().toString(36)}`;
    const blocker: ExecutiveBlocker = {
      id,
      description: cleanDesc,
      relatedProject: input.relatedProject,
      relatedTask: input.relatedTask,
      impact: input.impact?.trim() || "Blocks progress until resolved",
      status: "open",
      suggestedResolution: input.suggestedResolution,
      dateIdentified: new Date().toISOString(),
    };

    const summary = `Blocker [open${blocker.relatedProject ? `, project: ${blocker.relatedProject}` : ""}]: ${blocker.description}`;

    const res = await this.memory.upsertMemory({
      id: blocker.id,
      category: "blockers",
      key: cleanDesc.slice(0, 48),
      value: JSON.stringify(blocker),
      summary,
      confidence: "confirmed",
      source: input.source ?? "executive_blocker_service",
      tags: [
        "blocker",
        "open",
        ...(blocker.relatedProject
          ? [normalizeMemoryKey(blocker.relatedProject)]
          : []),
      ],
      forceOverwrite: true,
    });

    if (!res.record) {
      throw new Error("Failed to persist blocker.");
    }
    return {
      blocker: parseBlockerRecord(res.record) ?? blocker,
      alreadyExists: false,
    };
  }

  public async resolveBlocker(query: string): Promise<ExecutiveBlocker | null> {
    const open = await this.listBlockers("open");
    const lower = query.toLowerCase();
    const match = open.find(
      (b) =>
        b.description.toLowerCase().includes(lower) ||
        lower.includes(b.description.toLowerCase())
    );
    if (!match) return null;

    const updated: ExecutiveBlocker = { ...match, status: "resolved" };
    const summary = `Blocker [resolved${updated.relatedProject ? `, project: ${updated.relatedProject}` : ""}]: ${updated.description}`;
    const res = await this.memory.upsertMemory({
      id: updated.id,
      category: "blockers",
      key: updated.description.slice(0, 48),
      value: JSON.stringify(updated),
      summary,
      confidence: "confirmed",
      source: "executive_blocker_service",
      tags: ["blocker", "resolved"],
      forceOverwrite: true,
    });
    return res.record ? parseBlockerRecord(res.record) : updated;
  }
}
