import fs from "node:fs";
import path from "node:path";

export interface CloudMemoryRecord {
  id: string;
  category: string;
  key: string;
  value: string;
  summary: string;
  confidence: string;
  source: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CloudAuditEntry {
  id?: number;
  timestamp: string;
  directive: string;
  routeTier: string;
  actionResolved: string;
  status: string;
}

export interface CloudImportResult {
  importedCount: number;
  skippedOlderCount: number;
  conflicts: Array<{
    id: string;
    category: string;
    key: string;
    cloudValue: string;
    localValue: string;
  }>;
}

export interface CloudRepository {
  readonly mode: "supabase" | "json-store";
  listMemory(userId: string): Promise<CloudMemoryRecord[]>;
  upsertMemory(userId: string, record: CloudMemoryRecord): Promise<void>;
  deleteMemory(userId: string, id: string): Promise<boolean>;
  importMemoryBatch(
    userId: string,
    records: CloudMemoryRecord[]
  ): Promise<CloudImportResult>;
  listAudits(userId: string, limit?: number): Promise<CloudAuditEntry[]>;
  appendAudit(userId: string, entry: Omit<CloudAuditEntry, "id">): Promise<void>;
}

/**
 * Managed Supabase PostgreSQL repository via PostgREST + service role key.
 * Every query explicitly filters by user_id for strict tenant isolation.
 */
export class SupabaseRestRepository implements CloudRepository {
  public readonly mode = "supabase" as const;
  private baseUrl: string;
  private serviceKey: string;

  constructor(supabaseUrl: string, serviceRoleKey: string) {
    this.baseUrl = supabaseUrl.replace(/\/+$/, "");
    this.serviceKey = serviceRoleKey;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const base: Record<string, string> = {
      apikey: this.serviceKey,
      "Content-Type": "application/json",
      ...extra,
    };
    // Legacy service_role JWTs (eyJ...) require Authorization: Bearer;
    // newer sb_secret_... keys must only be passed in the apikey header.
    if (!this.serviceKey.startsWith("sb_")) {
      base.Authorization = `Bearer ${this.serviceKey}`;
    }
    return base;
  }

  public async listMemory(userId: string): Promise<CloudMemoryRecord[]> {
    const url = `${this.baseUrl}/rest/v1/executive_memory?user_id=eq.${encodeURIComponent(userId)}&order=updated_at.desc`;
    const resp = await fetch(url, {
      headers: this.headers(),
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      throw new Error(`Supabase listMemory failed (${resp.status})`);
    }
    const rows = (await resp.json()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      category: String(r.category),
      key: String(r.key_slug),
      value: String(r.value_text),
      summary: String(r.summary_text),
      confidence: String(r.confidence || "confirmed"),
      source: String(r.source || "cloud"),
      tags: Array.isArray(r.tags_json)
        ? r.tags_json.filter((t): t is string => typeof t === "string")
        : [],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public async upsertMemory(
    userId: string,
    record: CloudMemoryRecord
  ): Promise<void> {
    const url = `${this.baseUrl}/rest/v1/executive_memory?on_conflict=user_id,id`;
    const resp = await fetch(url, {
      method: "POST",
      headers: this.headers({ Prefer: "resolution=merge-duplicates" }),
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        id: record.id,
        user_id: userId,
        category: record.category,
        key_slug: record.key,
        value_text: record.value,
        summary_text: record.summary,
        confidence: record.confidence,
        source: record.source,
        tags_json: record.tags,
        created_at: record.createdAt,
        updated_at: record.updatedAt,
      }),
    });
    if (!resp.ok) {
      throw new Error(`Supabase upsertMemory failed (${resp.status})`);
    }
  }

  public async deleteMemory(userId: string, id: string): Promise<boolean> {
    const url = `${this.baseUrl}/rest/v1/executive_memory?user_id=eq.${encodeURIComponent(userId)}&id=eq.${encodeURIComponent(id)}`;
    const resp = await fetch(url, {
      method: "DELETE",
      headers: this.headers({ Prefer: "return=representation" }),
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      throw new Error(`Supabase deleteMemory failed (${resp.status})`);
    }
    const deleted = (await resp.json()) as unknown[];
    return deleted.length > 0;
  }

  public async importMemoryBatch(
    userId: string,
    records: CloudMemoryRecord[]
  ): Promise<CloudImportResult> {
    const existing = await this.listMemory(userId);
    const byId = new Map(existing.map((r) => [r.id, r]));
    let importedCount = 0;
    let skippedOlderCount = 0;
    const conflicts: CloudImportResult["conflicts"] = [];

    for (const rec of records) {
      const current = byId.get(rec.id);
      if (!current) {
        await this.upsertMemory(userId, rec);
        importedCount += 1;
        continue;
      }
      if (current.value === rec.value) {
        skippedOlderCount += 1;
        continue;
      }
      if (rec.updatedAt > current.updatedAt) {
        await this.upsertMemory(userId, rec);
        importedCount += 1;
      } else {
        conflicts.push({
          id: rec.id,
          category: rec.category,
          key: rec.key,
          cloudValue: current.value,
          localValue: rec.value,
        });
      }
    }

    return { importedCount, skippedOlderCount, conflicts };
  }

  public async listAudits(
    userId: string,
    limit = 25
  ): Promise<CloudAuditEntry[]> {
    const url = `${this.baseUrl}/rest/v1/audit_logs?user_id=eq.${encodeURIComponent(userId)}&order=timestamp.desc&limit=${limit}`;
    const resp = await fetch(url, {
      headers: this.headers(),
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      throw new Error(`Supabase listAudits failed (${resp.status})`);
    }
    const rows = (await resp.json()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: typeof r.id === "number" ? r.id : undefined,
      timestamp: String(r.timestamp),
      directive: String(r.directive),
      routeTier: String(r.route_tier),
      actionResolved: String(r.action_resolved),
      status: String(r.status),
    }));
  }

  public async appendAudit(
    userId: string,
    entry: Omit<CloudAuditEntry, "id">
  ): Promise<void> {
    const url = `${this.baseUrl}/rest/v1/audit_logs`;
    const resp = await fetch(url, {
      method: "POST",
      headers: this.headers(),
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        user_id: userId,
        timestamp: entry.timestamp,
        directive: entry.directive,
        route_tier: entry.routeTier,
        action_resolved: entry.actionResolved,
        status: entry.status,
      }),
    });
    if (!resp.ok) {
      throw new Error(`Supabase appendAudit failed (${resp.status})`);
    }
  }
}

interface JsonStoreShape {
  memoryByUser: Record<string, Record<string, CloudMemoryRecord>>;
  auditsByUser: Record<string, CloudAuditEntry[]>;
}

/**
 * Local/dev fallback repository persisting user-isolated data on the server
 * filesystem (.aegis-cloud-data/store.json) when SUPABASE_URL is not configured.
 */
export class JsonFileCloudRepository implements CloudRepository {
  public readonly mode = "json-store" as const;
  private filePath: string;
  private state: JsonStoreShape;

  constructor(dataDir = path.resolve(process.cwd(), ".aegis-cloud-data")) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "store.json");
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): JsonStoreShape {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<JsonStoreShape>;
        return {
          memoryByUser: parsed.memoryByUser ?? {},
          auditsByUser: parsed.auditsByUser ?? {},
        };
      }
    } catch {
      // Start fresh if unreadable
    }
    return { memoryByUser: {}, auditsByUser: {} };
  }

  private flushToDisk(): void {
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf-8");
  }

  public async listMemory(userId: string): Promise<CloudMemoryRecord[]> {
    const map = this.state.memoryByUser[userId] ?? {};
    return Object.values(map).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  public async upsertMemory(
    userId: string,
    record: CloudMemoryRecord
  ): Promise<void> {
    if (!this.state.memoryByUser[userId]) {
      this.state.memoryByUser[userId] = {};
    }
    this.state.memoryByUser[userId][record.id] = record;
    this.flushToDisk();
  }

  public async deleteMemory(userId: string, id: string): Promise<boolean> {
    const map = this.state.memoryByUser[userId];
    if (!map || !(id in map)) return false;
    delete map[id];
    this.flushToDisk();
    return true;
  }

  public async importMemoryBatch(
    userId: string,
    records: CloudMemoryRecord[]
  ): Promise<CloudImportResult> {
    if (!this.state.memoryByUser[userId]) {
      this.state.memoryByUser[userId] = {};
    }
    const map = this.state.memoryByUser[userId];
    let importedCount = 0;
    let skippedOlderCount = 0;
    const conflicts: CloudImportResult["conflicts"] = [];

    for (const rec of records) {
      const current = map[rec.id];
      if (!current) {
        map[rec.id] = rec;
        importedCount += 1;
        continue;
      }
      if (current.value === rec.value) {
        skippedOlderCount += 1;
        continue;
      }
      if (rec.updatedAt > current.updatedAt) {
        map[rec.id] = rec;
        importedCount += 1;
      } else {
        conflicts.push({
          id: rec.id,
          category: rec.category,
          key: rec.key,
          cloudValue: current.value,
          localValue: rec.value,
        });
      }
    }

    this.flushToDisk();
    return { importedCount, skippedOlderCount, conflicts };
  }

  public async listAudits(
    userId: string,
    limit = 25
  ): Promise<CloudAuditEntry[]> {
    const list = this.state.auditsByUser[userId] ?? [];
    return list.slice(0, limit);
  }

  public async appendAudit(
    userId: string,
    entry: Omit<CloudAuditEntry, "id">
  ): Promise<void> {
    if (!this.state.auditsByUser[userId]) {
      this.state.auditsByUser[userId] = [];
    }
    const list = this.state.auditsByUser[userId];
    list.unshift({ ...entry, id: list.length + 1 });
    if (list.length > 200) {
      list.length = 200;
    }
    this.flushToDisk();
  }
}

export function createCloudRepository(
  env: Record<string, string | undefined>
): CloudRepository {
  const supabaseUrl = env.SUPABASE_URL?.trim();
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (supabaseUrl && serviceKey) {
    return new SupabaseRestRepository(supabaseUrl, serviceKey);
  }
  if (
    env.NODE_ENV === "production" &&
    env.AEGIS_ALLOW_JSON_STORE_IN_PROD !== "true"
  ) {
    throw new Error(
      "PRODUCTION_DB_UNCONFIGURED: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in production."
    );
  }
  return new JsonFileCloudRepository();
}
