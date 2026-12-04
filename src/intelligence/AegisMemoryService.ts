import { invoke } from "@tauri-apps/api/core";
import type {
  ConfidenceLevel,
  MemoryCategory,
  MemoryConflict,
  MemoryRecord,
  MemoryStorageAdapter,
} from "./types";

interface TauriExecutiveMemoryRow {
  id: string;
  category: string;
  key: string;
  value: string;
  summary: string;
  confidence: string;
  source: string;
  tagsJson: string;
  createdAt: string;
  updatedAt: string;
}

export class TauriSqliteMemoryAdapter implements MemoryStorageAdapter {
  public async loadAll(): Promise<MemoryRecord[]> {
    const rows = await invoke<TauriExecutiveMemoryRow[]>("memory_list");
    return rows.map((row) => {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(row.tagsJson);
        if (Array.isArray(parsed)) {
          tags = parsed.filter((t): t is string => typeof t === "string");
        }
      } catch {
        tags = [];
      }
      return {
        id: row.id,
        category: row.category as MemoryCategory,
        key: row.key,
        value: row.value,
        summary: row.summary,
        confidence: (row.confidence as ConfidenceLevel) || "confirmed",
        source: row.source,
        tags,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }

  public async upsert(record: MemoryRecord): Promise<void> {
    const payload: TauriExecutiveMemoryRow = {
      id: record.id,
      category: record.category,
      key: record.key,
      value: record.value,
      summary: record.summary,
      confidence: record.confidence,
      source: record.source,
      tagsJson: JSON.stringify(record.tags),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
    await invoke("memory_upsert", { record: payload });
  }

  public async remove(id: string): Promise<boolean> {
    return invoke<boolean>("memory_delete", { id });
  }
}

const VALID_CATEGORIES = new Set<MemoryCategory>([
  "owner_profile",
  "preferences",
  "goals",
  "projects",
  "tasks",
  "blockers",
  "episodic",
  "working",
  "decisions",
  "constraints",
]);

function sanitizeStoredRecord(raw: unknown): MemoryRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== "string" ||
    !r.id.trim() ||
    typeof r.category !== "string" ||
    !VALID_CATEGORIES.has(r.category as MemoryCategory) ||
    typeof r.key !== "string" ||
    !r.key.trim() ||
    typeof r.value !== "string"
  ) {
    return null;
  }

  const now = new Date().toISOString();
  const createdAt =
    typeof r.createdAt === "string" && r.createdAt.trim() ? r.createdAt : now;
  const updatedAt =
    typeof r.updatedAt === "string" && r.updatedAt.trim()
      ? r.updatedAt
      : createdAt;
  const tags = Array.isArray(r.tags)
    ? r.tags.filter((t): t is string => typeof t === "string")
    : [];
  const confidence: ConfidenceLevel =
    r.confidence === "confirmed" ||
    r.confidence === "inferred" ||
    r.confidence === "pending_clarification"
      ? r.confidence
      : "confirmed";

  return {
    id: r.id,
    category: r.category as MemoryCategory,
    key: r.key,
    value: r.value,
    summary:
      typeof r.summary === "string" && r.summary.trim()
        ? r.summary
        : `${r.key}: ${r.value}`,
    confidence,
    source: typeof r.source === "string" ? r.source : "persisted",
    tags,
    createdAt,
    updatedAt,
  };
}

export class IndexedDbMemoryAdapter implements MemoryStorageAdapter {
  private readonly dbName = "aegis_executive_memory";
  private readonly storeName = "records";
  private dbPromise: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") {
      return Promise.reject(
        new Error("IndexedDB unavailable in this browser environment.")
      );
    }
    if (this.dbPromise) {
      return this.dbPromise;
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: "id" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error("Failed to open IndexedDB memory store."));
      };
      req.onblocked = () => {
        this.dbPromise = null;
        reject(new Error("IndexedDB memory store open was blocked."));
      };
    });

    return this.dbPromise;
  }

  public async loadAll(): Promise<MemoryRecord[]> {
    const db = await this.openDb();
    return new Promise<MemoryRecord[]>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readonly");
      const store = tx.objectStore(this.storeName);
      const req = store.getAll();
      req.onsuccess = () => {
        const rawList = Array.isArray(req.result) ? req.result : [];
        const clean: MemoryRecord[] = [];
        for (const item of rawList) {
          const parsed = sanitizeStoredRecord(item);
          if (parsed) {
            clean.push(parsed);
          }
        }
        resolve(clean);
      };
      req.onerror = () =>
        reject(req.error ?? new Error("IndexedDB loadAll failed."));
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB loadAll transaction aborted."));
    });
  }

  public async upsert(record: MemoryRecord): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readwrite");
      tx.objectStore(this.storeName).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error("IndexedDB upsert failed."));
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB upsert transaction aborted."));
    });
  }

  public async remove(id: string): Promise<boolean> {
    const db = await this.openDb();
    return new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readwrite");
      const store = tx.objectStore(this.storeName);
      const getReq = store.getKey(id);
      let existed = false;
      getReq.onsuccess = () => {
        existed = getReq.result !== undefined;
        store.delete(id);
      };
      tx.oncomplete = () => resolve(existed);
      tx.onerror = () =>
        reject(tx.error ?? new Error("IndexedDB remove failed."));
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB remove transaction aborted."));
    });
  }
}

export class CloudApiMemoryAdapter implements MemoryStorageAdapter {
  private baseUrl: string;

  constructor(baseUrl = "") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  public async loadAll(): Promise<MemoryRecord[]> {
    const resp = await fetch(`${this.baseUrl}/api/memory`, {
      credentials: "include",
    });
    if (resp.status === 401) {
      throw new Error("AUTH_REQUIRED");
    }
    if (!resp.ok) {
      throw new Error(`Cloud memory load failed (${resp.status})`);
    }
    const data = (await resp.json()) as { records?: unknown[] };
    const rawList = Array.isArray(data.records) ? data.records : [];
    const clean: MemoryRecord[] = [];
    for (const item of rawList) {
      const parsed = sanitizeStoredRecord(item);
      if (parsed) clean.push(parsed);
    }
    return clean;
  }

  public async upsert(record: MemoryRecord): Promise<void> {
    const resp = await fetch(`${this.baseUrl}/api/memory`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(record),
    });
    if (resp.status === 401) {
      throw new Error("AUTH_REQUIRED");
    }
    if (!resp.ok) {
      throw new Error(`Cloud memory upsert failed (${resp.status})`);
    }
  }

  public async remove(id: string): Promise<boolean> {
    const resp = await fetch(
      `${this.baseUrl}/api/memory?id=${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        credentials: "include",
      }
    );
    if (resp.status === 401) {
      throw new Error("AUTH_REQUIRED");
    }
    if (!resp.ok) {
      throw new Error(`Cloud memory delete failed (${resp.status})`);
    }
    const data = (await resp.json()) as { deleted?: boolean };
    return Boolean(data.deleted);
  }

  public async importBatch(records: MemoryRecord[]): Promise<{
    importedCount: number;
    skippedOlderCount: number;
    conflicts: Array<{
      id: string;
      category: string;
      key: string;
      cloudValue: string;
      localValue: string;
    }>;
  }> {
    const resp = await fetch(`${this.baseUrl}/api/memory/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ records }),
    });
    if (resp.status === 401) {
      throw new Error("AUTH_REQUIRED");
    }
    if (!resp.ok) {
      throw new Error(`Cloud memory import failed (${resp.status})`);
    }
    return resp.json();
  }
}

export class InMemoryStorageAdapter implements MemoryStorageAdapter {
  private records = new Map<string, MemoryRecord>();

  constructor(initial: MemoryRecord[] = []) {
    for (const r of initial) {
      this.records.set(r.id, { ...r });
    }
  }

  public async loadAll(): Promise<MemoryRecord[]> {
    return Array.from(this.records.values()).map((r) => ({ ...r, tags: [...r.tags] }));
  }

  public async upsert(record: MemoryRecord): Promise<void> {
    this.records.set(record.id, { ...record, tags: [...record.tags] });
  }

  public async remove(id: string): Promise<boolean> {
    return this.records.delete(id);
  }
}

export function createDefaultMemoryAdapter(): MemoryStorageAdapter {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return new TauriSqliteMemoryAdapter();
  }
  return new CloudApiMemoryAdapter();
}

export function normalizeMemoryKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

export class AegisMemoryService {
  private adapter: MemoryStorageAdapter;
  private cache = new Map<string, MemoryRecord>();
  private workingMemory = new Map<string, MemoryRecord>();
  private initialized = false;

  constructor(adapter: MemoryStorageAdapter = createDefaultMemoryAdapter()) {
    this.adapter = adapter;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    await this.reload();
  }

  public async reload(): Promise<void> {
    const loaded = await this.adapter.loadAll();
    this.cache.clear();
    this.workingMemory.clear();
    for (const rec of loaded) {
      if (rec.category === "working") {
        this.workingMemory.set(rec.id, rec);
      } else {
        this.cache.set(rec.id, rec);
      }
    }
    this.initialized = true;
  }

  public getByCategory(category: MemoryCategory): MemoryRecord[] {
    const source =
      category === "working" ? this.workingMemory.values() : this.cache.values();
    return Array.from(source)
      .filter((r) => r.category === category)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public getAllDurable(): MemoryRecord[] {
    return Array.from(this.cache.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  public getById(id: string): MemoryRecord | undefined {
    return this.cache.get(id) ?? this.workingMemory.get(id);
  }

  public findByKey(category: MemoryCategory, key: string): MemoryRecord | undefined {
    const norm = normalizeMemoryKey(key);
    return this.getByCategory(category).find(
      (r) => normalizeMemoryKey(r.key) === norm
    );
  }

  public detectConflict(
    category: MemoryCategory,
    key: string,
    incomingValue: string
  ): MemoryConflict | null {
    const existing = this.findByKey(category, key);
    if (!existing) return null;
    if (existing.confidence !== "confirmed") return null;

    const a = existing.value.trim().toLowerCase();
    const b = incomingValue.trim().toLowerCase();
    if (a === b) return null;

    return {
      recordId: existing.id,
      category,
      key: existing.key,
      existingValue: existing.value,
      incomingValue,
      existingUpdatedAt: existing.updatedAt,
    };
  }

  public async upsertMemory(params: {
    id?: string;
    category: MemoryCategory;
    key: string;
    value: string;
    summary?: string;
    confidence?: ConfidenceLevel;
    source: string;
    tags?: string[];
    forceOverwrite?: boolean;
  }): Promise<{ record?: MemoryRecord; conflict?: MemoryConflict }> {
    await this.init();

    const normKey = normalizeMemoryKey(params.key) || "note";
    const id = params.id ?? `${params.category}:${normKey}`;
    const existing = this.getById(id) ?? this.findByKey(params.category, normKey);

    if (existing && !params.forceOverwrite) {
      const conflict = this.detectConflict(params.category, normKey, params.value);
      if (conflict) {
        return { conflict };
      }
    }

    const now = new Date().toISOString();
    const record: MemoryRecord = {
      id: existing?.id ?? id,
      category: params.category,
      key: params.key.trim(),
      value: params.value.trim(),
      summary: (params.summary ?? `${params.key}: ${params.value}`).trim(),
      confidence: params.confidence ?? "confirmed",
      source: params.source,
      tags: Array.from(
        new Set([
          params.category,
          ...(params.tags ?? []),
          ...params.key.toLowerCase().split(/\W+/).filter((t) => t.length > 2),
        ])
      ),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (params.category === "working") {
      this.workingMemory.set(record.id, record);
    } else {
      this.cache.set(record.id, record);
      await this.adapter.upsert(record);
    }

    return { record };
  }

  public async forgetMatching(query: string): Promise<MemoryRecord[]> {
    await this.init();
    const terms = query
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 2 && !["forget", "remove", "delete", "about", "this", "that"].includes(w));
    if (terms.length === 0) return [];

    const removed: MemoryRecord[] = [];
    for (const rec of Array.from(this.cache.values())) {
      const haystack = `${rec.key} ${rec.value} ${rec.summary}`.toLowerCase();
      if (terms.some((t) => haystack.includes(t))) {
        this.cache.delete(rec.id);
        await this.adapter.remove(rec.id);
        removed.push(rec);
      }
    }
    return removed;
  }

  public search(query: string, limit = 8): MemoryRecord[] {
    const terms = query
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length > 2);

    const all = [...this.workingMemory.values(), ...this.cache.values()];
    const scored = all.map((rec) => {
      const haystack = `${rec.category} ${rec.key} ${rec.value} ${rec.summary} ${rec.tags.join(" ")}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (haystack.includes(t)) score += 3;
      }
      if (rec.confidence === "confirmed") score += 1;
      // Slight recency boost
      const ageHours =
        (Date.now() - Date.parse(rec.updatedAt || "")) / 3_600_000;
      if (Number.isFinite(ageHours) && ageHours < 24) score += 1.5;
      return { rec, score };
    });

    return scored
      .filter((s) => s.score > 0 || terms.length === 0)
      .sort((a, b) => b.score - a.score || b.rec.updatedAt.localeCompare(a.rec.updatedAt))
      .slice(0, limit)
      .map((s) => s.rec);
  }
}
