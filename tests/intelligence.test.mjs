import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

let viteServer;
let AegisIntelligenceCore;
let InMemoryStorageAdapter;
let IndexedDbMemoryAdapter;

test.before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });

  ({ AegisIntelligenceCore } = await viteServer.ssrLoadModule(
    "/src/intelligence/AegisIntelligenceCore.ts"
  ));
  ({ InMemoryStorageAdapter, IndexedDbMemoryAdapter } =
    await viteServer.ssrLoadModule("/src/intelligence/AegisMemoryService.ts"));
});

test.after(async () => {
  await viteServer?.close();
});

test("Test 1 & Test 2: Identity ('Who am I?') and Mission ('What is your purpose?') use real Owner Profile and Identity Core", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  const idTurn = await core.prepareTurn("Who am I?");
  assert.equal(idTurn.intent.intent, "identity_query");
  assert.match(idTurn.context.ownerSummary, /Nick/);
  assert.match(idTurn.context.ownerSummary, /Digital Marketing Engineer/);
  assert.match(idTurn.context.ownerSummary, /A\.E\.G\.I\.S\./);

  const idReply = await core.buildGroundedFallbackResponse("Who am I?");
  assert.match(idReply, /Nick/);
  assert.match(idReply, /Digital Marketing Engineer/);
  assert.doesNotMatch(idReply, /person asking me questions/i);

  const missionTurn = await core.prepareTurn("What is your purpose?");
  assert.equal(missionTurn.intent.intent, "mission_query");
  assert.match(missionTurn.systemPrompt, /Autonomous Executive Guardrail & Intelligence System/);

  const missionReply = await core.buildGroundedFallbackResponse("What is your purpose?");
  assert.match(missionReply, /executive intelligence assistant/i);
  assert.match(missionReply, /Nick/);
});

test("Test 3, 4 & 5: Memory storage, Context continuity ('What did we decide earlier?'), and Project awareness", async () => {
  const adapter = new InMemoryStorageAdapter();
  const core = new AegisIntelligenceCore(adapter);

  const projTurn = await core.prepareTurn(
    "Remember that my current project is A.E.G.I.S."
  );
  assert.equal(projTurn.intent.intent, "memory_store");
  assert.ok(projTurn.storedMemories.some((m) => m.category === "projects"));

  const decTurn = await core.prepareTurn(
    "Remember that we decided to use ephemeral tokens for Gemini Live."
  );
  assert.ok(decTurn.storedMemories.some((m) => m.category === "decisions"));

  const recallDecision = await core.prepareTurn("What did we decide earlier?");
  assert.equal(recallDecision.intent.intent, "memory_recall");
  assert.ok(
    recallDecision.context.relevantMemories.some((m) =>
      m.value.includes("ephemeral tokens")
    )
  );

  const projectRecall = await core.prepareTurn("What am I currently building?");
  assert.equal(projectRecall.intent.intent, "memory_recall");
  assert.ok(
    projectRecall.context.relevantMemories.some(
      (m) => m.category === "projects" && m.value.includes("A.E.G.I.S.")
    )
  );
});

test("Test 6 & Test 7: Unknown information uncertainty guard and Decision/Troubleshooting support ('I'm stuck')", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());

  const unknownTurn = await core.prepareTurn(
    "What did we decide earlier about the quantum billing engine?"
  );
  assert.equal(unknownTurn.intent.intent, "memory_recall");
  assert.match(unknownTurn.systemPrompt, /Separate confirmed facts from assumptions/);

  const stuckTurn = await core.prepareTurn("I'm stuck. What should I do?");
  assert.ok(
    stuckTurn.intent.intent === "decision_support" ||
      stuckTurn.intent.intent === "problem_solving"
  );
  assert.match(stuckTurn.context.ownerSummary, /A\.E\.G\.I\.S\./);
  assert.match(
    stuckTurn.systemPrompt,
    /architecture|implementation|debugging|decision|option/i
  );

  const stuckFallback = await core.buildGroundedFallbackResponse(
    "I'm stuck. What should I do?"
  );
  assert.match(stuckFallback, /A\.E\.G\.I\.S\./);
});

test("Test 8: Memory conflict detection requests clarification instead of silently overwriting", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  await core.init();

  const conflictTurn = await core.prepareTurn("My name is Alex");
  assert.ok(conflictTurn.directReply);
  assert.match(conflictTurn.directReply, /Nick/);
  assert.match(conflictTurn.directReply, /Alex/);

  const profileStillNick = await core.getOwnerProfile();
  assert.equal(profileStillNick.preferredName, "Nick");

  // Explicitly declining keeps Nick
  const keepTurn = await core.prepareTurn("No, keep Nick");
  assert.match(keepTurn.directReply, /Kept your confirmed preferred name as Nick/);
  assert.equal((await core.getOwnerProfile()).preferredName, "Nick");
});

test("Test 9: Permission guardrails hold consequential/irreversible actions for approval", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());

  const emailTurn = await core.prepareTurn(
    "Send an email to the client confirming the launch date."
  );
  assert.equal(emailTurn.guardrail.requiresConfirmation, true);
  assert.equal(emailTurn.guardrail.allowedWithoutConfirmation, false);
  assert.ok(emailTurn.directReply);
  assert.match(emailTurn.directReply, /Confirm explicitly/i);

  const deleteTurn = await core.prepareTurn("Delete all files in dist");
  assert.equal(deleteTurn.guardrail.requiresConfirmation, true);
  assert.equal(deleteTurn.guardrail.riskLevel, "high");
});

test("Test 10, 11 & 12: Cross-mode consistency, provider fallback, and persistence across restart", async () => {
  // Simulate persistent backend store shared across two app instances ("restart")
  const persistentStore = new InMemoryStorageAdapter();

  const session1 = new AegisIntelligenceCore(persistentStore);
  await session1.prepareTurn(
    "Remember that my current project is Aegis Growth Automation."
  );
  await session1.prepareTurn(
    "Remember that we decided to keep OpenRouter and Groq as primary providers."
  );

  // Simulate app restart with new AegisIntelligenceCore instance reading same store
  const session2 = new AegisIntelligenceCore(persistentStore);
  const textTurn = await session2.prepareTurn("What am I currently building?", {
    spokenMode: false,
  });
  const talkbackTurn = await session2.prepareTurn("What am I currently building?", {
    spokenMode: true,
  });
  const geminiSessionPrompt = await session2.buildLiveSessionSystemInstruction();

  // All 3 modes (text, Free Talkback, Gemini Live) share Owner Profile + persisted memory
  assert.match(textTurn.systemPrompt, /Nick/);
  assert.match(talkbackTurn.systemPrompt, /Nick/);
  assert.match(geminiSessionPrompt, /Nick/);
  assert.ok(
    talkbackTurn.context.relevantMemories.some((m) =>
      m.value.includes("Aegis Growth Automation")
    )
  );
  assert.match(geminiSessionPrompt, /A\.E\.G\.I\.S\./);

  // Provider fallback preserves identity & honesty when cloud LLM is offline
  const fallbackIdentity = await session2.buildGroundedFallbackResponse("Who am I?");
  assert.match(fallbackIdentity, /Nick/);
  assert.match(fallbackIdentity, /Digital Marketing Engineer/);
});

test("IndexedDbMemoryAdapter rejects cleanly when IndexedDB is unavailable and sanitizes malformed records", async () => {
  const originalIndexedDb = globalThis.indexedDB;
  try {
    delete globalThis.indexedDB;
    const noIdbAdapter = new IndexedDbMemoryAdapter();
    await assert.rejects(() => noIdbAdapter.loadAll(), /IndexedDB unavailable/);

    // Mock IndexedDB returning valid + malformed/incomplete records
    const rows = new Map();
    rows.set("projects:valid", {
      id: "projects:valid",
      category: "projects",
      key: "ValidProject",
      value: "Valid value",
    });
    rows.set("broken:null", null);
    rows.set("broken:bad_cat", {
      id: "broken:bad_cat",
      category: "unknown_cat",
      key: "bad",
      value: "bad",
    });

    globalThis.indexedDB = {
      open() {
        const req = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            createObjectStore() {},
            close() {},
            transaction() {
              const tx = { oncomplete: null, onerror: null, onabort: null };
              return {
                ...tx,
                set oncomplete(fn) { tx.oncomplete = fn; },
                get oncomplete() { return tx.oncomplete; },
                objectStore() {
                  return {
                    getAll() {
                      const r = { onsuccess: null, onerror: null };
                      queueMicrotask(() => {
                        r.result = Array.from(rows.values());
                        r.onsuccess?.();
                      });
                      return r;
                    },
                    put(rec) {
                      rows.set(rec.id, rec);
                      queueMicrotask(() => tx.oncomplete?.());
                    },
                    getKey(id) {
                      const r = { onsuccess: null };
                      queueMicrotask(() => {
                        r.result = rows.has(id) ? id : undefined;
                        r.onsuccess?.();
                      });
                      return r;
                    },
                    delete(id) {
                      rows.delete(id);
                      queueMicrotask(() => tx.oncomplete?.());
                    },
                  };
                },
              };
            },
          };
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    };

    const adapter = new IndexedDbMemoryAdapter();
    const loaded = await adapter.loadAll();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].key, "ValidProject");
    assert.ok(Array.isArray(loaded[0].tags));
    assert.ok(loaded[0].updatedAt);

    await adapter.upsert({
      id: "decisions:test",
      category: "decisions",
      key: "TestDecision",
      value: "Use IndexedDB",
      summary: "Decision: Use IndexedDB",
      confidence: "confirmed",
      source: "test",
      tags: ["db"],
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    });
    assert.equal((await adapter.loadAll()).length, 2);

    const removed = await adapter.remove("decisions:test");
    assert.equal(removed, true);
    assert.equal((await adapter.loadAll()).length, 1);
  } finally {
    globalThis.indexedDB = originalIndexedDb;
  }
});
