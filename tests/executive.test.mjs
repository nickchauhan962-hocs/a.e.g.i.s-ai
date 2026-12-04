import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

let viteServer;
let AegisIntelligenceCore;
let InMemoryStorageAdapter;
let TauriSqliteMemoryAdapter;

test.before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });

  ({ AegisIntelligenceCore } = await viteServer.ssrLoadModule(
    "/src/intelligence/AegisIntelligenceCore.ts"
  ));
  ({ InMemoryStorageAdapter, TauriSqliteMemoryAdapter } =
    await viteServer.ssrLoadModule("/src/intelligence/AegisMemoryService.ts"));
});

test.after(async () => {
  await viteServer?.close();
});

test("1 & 2. Project creation, retrieval, milestone completion, and duplicate prevention", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  await core.init();

  const created1 = await core.projects.createOrUpdateProject({
    name: "A.E.G.I.S.",
    status: "active",
    priority: "high",
  });
  assert.equal(created1.created, false); // Already seeded, merged without duplicate!

  const created2 = await core.projects.createOrUpdateProject({
    name: "Growth Engine",
    description: "SEO & AI automation suite",
    priority: "medium",
  });
  assert.equal(created2.created, true);

  const dup = await core.projects.createOrUpdateProject({
    name: "growth engine",
    description: "SEO & AI automation suite v2",
  });
  assert.equal(dup.created, false);

  const all = await core.projects.listProjects();
  assert.equal(all.length, 2);

  const msRes = await core.projects.completeMilestone(
    "A.E.G.I.S.",
    "Phase 9 Command Center"
  );
  assert.ok(msRes);
  assert.equal(msRes.milestone.completed, true);
});

test("3, 4, 5 & 11. Task creation, project association, completion, reopening, and unknown deadlines remaining unknown", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  await core.init();

  const turn = await core.prepareTurn(
    "Add a task to finish A.E.G.I.S. memory verification."
  );
  assert.ok(turn.directReply);
  assert.match(turn.directReply, /finish A\.E\.G\.I\.S\. memory verification/i);
  assert.match(turn.directReply, /A\.E\.G\.I\.S\./);
  assert.match(turn.directReply, /No due date has been assigned/i);

  const tasks = await core.tasks.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].dueDate, undefined);
  assert.equal(tasks[0].priority, "unknown");
  assert.equal(tasks[0].projectName, "A.E.G.I.S.");
  assert.equal(core.tasks.getOverdueTasks(tasks).length, 0);
  assert.equal(core.tasks.getTasksWithoutDueDate(tasks).length, 1);

  const doneTurn = await core.prepareTurn(
    "Mark finish A.E.G.I.S. memory verification as completed"
  );
  assert.match(doneTurn.directReply, /completed/i);
  assert.equal((await core.tasks.listTasks())[0].status, "completed");
  assert.ok((await core.tasks.listTasks())[0].completedAt);

  const reopenTurn = await core.prepareTurn(
    "Reopen task finish A.E.G.I.S. memory verification"
  );
  assert.match(reopenTurn.directReply, /Reopened/i);
  assert.equal((await core.tasks.listTasks())[0].status, "pending");
});

test("6, 7 & 8. Goal creation, decision recording, and blocker identification", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  await core.init();

  const goal = await core.goals.createOrUpdateGoal({
    title: "Launch AI Product MVP",
    category: "short_term",
    relatedProjects: ["A.E.G.I.S."],
  });
  assert.equal(goal.targetDate, undefined);
  assert.equal((await core.goals.listGoals()).length >= 2, true);

  const dec = await core.decisions.recordDecision({
    title: "Use ephemeral tokens",
    chosenDirection: "Mint short-lived auth_tokens on backend only",
    relatedProject: "A.E.G.I.S.",
  });
  assert.ok(dec.decision);

  await core.blockers.recordBlocker({
    description: "Rust toolchain not installed on Windows",
    relatedProject: "A.E.G.I.S.",
  });

  const blockerTurn = await core.prepareTurn("What's blocking our current project?");
  assert.match(blockerTurn.directReply, /Rust toolchain not installed/);
});

test("9 & 10. Daily briefing accuracy and evidence-based priority recommendations", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  await core.init();

  // Two tasks with unknown priority/dates -> recommender asks for clarification instead of guessing
  await core.tasks.createTask({
    title: "Write release checklist",
    projectName: "A.E.G.I.S.",
  });
  await core.tasks.createTask({
    title: "Audit CSS styles",
    projectName: "A.E.G.I.S.",
  });

  const tieTurn = await core.prepareTurn("What should I prioritize?");
  assert.match(tieTurn.directReply, /without assigned priorities or due dates/i);

  // Now create a high-priority task that unblocks another task -> clear winner!
  const verifyTask = await core.tasks.createTask({
    title: "Finish A.E.G.I.S. memory verification",
    projectName: "A.E.G.I.S.",
    priority: "high",
  });
  await core.tasks.createTask({
    title: "Ship desktop installer",
    projectName: "A.E.G.I.S.",
    dependencies: [verifyTask.task.title],
  });

  const clearTurn = await core.prepareTurn("What should I prioritize?");
  assert.match(clearTurn.directReply, /Finish A\.E\.G\.I\.S\. memory verification/);
  assert.match(clearTurn.directReply, /high priority|unblocks/i);

  const briefingTurn = await core.prepareTurn("Give me my daily briefing.");
  assert.match(briefingTurn.directReply, /Active projects: A\.E\.G\.I\.S\./);
  assert.match(briefingTurn.directReply, /No overdue tasks\./);
  assert.match(briefingTurn.directReply, /No tasks with a due date for today\./);
});

test("Proactive intelligence offers confirmation without auto-creating records", async () => {
  const core = new AegisIntelligenceCore(new InMemoryStorageAdapter());
  await core.init();

  const proposeDecision = await core.prepareTurn(
    "We should finish the Gemini Live memory synchronization before adding another feature."
  );
  assert.match(proposeDecision.directReply, /official project decision/i);
  assert.equal((await core.decisions.listDecisions()).length, 0);

  const confirmDecision = await core.prepareTurn("Yes, record it");
  assert.match(confirmDecision.directReply, /Recorded decision/i);
  assert.equal((await core.decisions.listDecisions()).length, 1);

  const proposeBlocker = await core.prepareTurn(
    "We cannot proceed until the Rust environment is installed."
  );
  assert.match(proposeBlocker.directReply, /open blocker/i);
  assert.equal((await core.blockers.listBlockers("open")).length, 0);

  const decline = await core.prepareTurn("No, skip");
  assert.match(decline.directReply, /won't store/i);
  assert.equal((await core.blockers.listBlockers("open")).length, 0);
});

test("12, 13, 14, 15 & 16. Persistence, conflict handling, guardrails, cross-mode consistency, and Tauri adapter compatibility", async () => {
  const sharedAdapter = new InMemoryStorageAdapter();
  const s1 = new AegisIntelligenceCore(sharedAdapter);
  await s1.prepareTurn("Add a task to verify IndexedDB persistence");

  // Restart with a fresh core instance
  const s2 = new AegisIntelligenceCore(sharedAdapter);
  const voiceBrief = await s2.prepareTurn("Give me my daily briefing", {
    spokenMode: true,
    source: "free_talkback",
  });
  const textBrief = await s2.prepareTurn("Give me my daily briefing", {
    spokenMode: false,
    source: "browser_directive",
  });
  const livePrompt = await s2.buildLiveSessionSystemInstruction();

  assert.match(voiceBrief.directReply, /verify IndexedDB persistence/);
  assert.equal(voiceBrief.directReply, textBrief.directReply);
  assert.match(livePrompt, /verify IndexedDB persistence/);

  // Guardrail blocks unauthorized deletion or strategic decision change
  const delGuard = await s2.prepareTurn("Delete project A.E.G.I.S.");
  assert.equal(delGuard.guardrail.requiresConfirmation, true);
  assert.match(delGuard.directReply, /Confirm explicitly/i);

  const decGuard = await s2.prepareTurn("Change confirmed decision on tokens");
  assert.equal(decGuard.guardrail.requiresConfirmation, true);

  // Confirmed decision conflict check
  await s2.decisions.recordDecision({
    title: "TTS Engine",
    chosenDirection: "Kokoro-82M",
  });
  const conflictRes = await s2.decisions.recordDecision({
    title: "TTS Engine",
    chosenDirection: "Piper only",
  });
  assert.ok(conflictRes.conflict);
  assert.equal(conflictRes.conflict.existingValue, "Kokoro-82M");

  // Verify TauriSqliteMemoryAdapter exists and exposes MemoryStorageAdapter contract
  const tauriAdapter = new TauriSqliteMemoryAdapter();
  assert.equal(typeof tauriAdapter.loadAll, "function");
  assert.equal(typeof tauriAdapter.upsert, "function");
  assert.equal(typeof tauriAdapter.remove, "function");
});
