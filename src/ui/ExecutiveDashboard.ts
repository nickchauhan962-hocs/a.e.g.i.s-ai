import type { AegisIntelligenceCore } from "../intelligence/AegisIntelligenceCore";
import {
  CloudApiMemoryAdapter,
  IndexedDbMemoryAdapter,
} from "../intelligence/AegisMemoryService";

export type ExecutiveTab =
  | "overview"
  | "projects"
  | "tasks"
  | "goals"
  | "decisions"
  | "briefing";

export class ExecutiveDashboard {
  private intelligence: AegisIntelligenceCore;
  private modal: HTMLElement;
  private contentEl: HTMLElement;
  private tabButtons: NodeListOf<HTMLButtonElement>;
  private activeTab: ExecutiveTab = "overview";
  private onSpeakBriefing?: (summary: string) => void;

  constructor(
    intelligence: AegisIntelligenceCore,
    onSpeakBriefing?: (summary: string) => void
  ) {
    this.intelligence = intelligence;
    this.onSpeakBriefing = onSpeakBriefing;

    this.modal = document.getElementById("executive-modal") as HTMLElement;
    this.contentEl = document.getElementById("executive-tab-content") as HTMLElement;
    this.tabButtons = document.querySelectorAll<HTMLButtonElement>(".exec-tab-btn");

    const openBtn = document.getElementById("btn-command-center");
    const closeBtn = document.getElementById("btn-close-executive");

    openBtn?.addEventListener("click", () => {
      void this.open();
    });
    closeBtn?.addEventListener("click", () => this.close());
    this.modal?.addEventListener("click", (e) => {
      if (e.target === this.modal) this.close();
    });

    this.tabButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = (btn.dataset.tab as ExecutiveTab) || "overview";
        this.activeTab = tab;
        this.tabButtons.forEach((b) =>
          b.classList.toggle("active", b === btn)
        );
        void this.render();
      });
    });

    this.intelligence.subscribe(() => {
      if (this.modal && !this.modal.classList.contains("hidden")) {
        void this.render();
      }
    });
  }

  public async open(): Promise<void> {
    this.modal.classList.remove("hidden");
    await this.render();
  }

  public close(): void {
    this.modal.classList.add("hidden");
  }

  public async render(): Promise<void> {
    if (!this.contentEl) return;
    await this.intelligence.init();

    const [projects, tasks, goals, decisions, blockers, briefing] =
      await Promise.all([
        this.intelligence.projects.listProjects(),
        this.intelligence.tasks.listTasks(),
        this.intelligence.goals.listGoals(),
        this.intelligence.decisions.listDecisions(),
        this.intelligence.blockers.listBlockers(),
        this.intelligence.briefing.buildDailyBriefing(),
      ]);

    this.contentEl.replaceChildren();

    if (this.activeTab === "overview") {
      const pending = tasks.filter((t) => t.status !== "completed");
      const completed = tasks.filter((t) => t.status === "completed");
      const openBlockers = blockers.filter((b) => b.status === "open");
      const activeProjects = projects.filter((p) => p.status !== "completed");
      const knownDeadlines = pending.filter((t) => Boolean(t.dueDate));

      const grid = this.el("div", "exec-stat-grid");
      grid.append(
        this.statCard("ACTIVE PROJECTS", String(activeProjects.length)),
        this.statCard("PENDING TASKS", String(pending.length)),
        this.statCard("COMPLETED TASKS", String(completed.length)),
        this.statCard("OPEN BLOCKERS", String(openBlockers.length))
      );
      this.contentEl.appendChild(grid);

      const recBox = this.el("div", "exec-card");
      recBox.append(
        this.el("div", "exec-card-title", "NEXT PRIORITY RECOMMENDATION"),
        this.el("div", "exec-card-body", briefing.recommendation.reason)
      );
      if (briefing.recommendation.clarificationQuestion) {
        recBox.appendChild(
          this.el(
            "div",
            "exec-card-meta",
            briefing.recommendation.clarificationQuestion
          )
        );
      }
      this.contentEl.appendChild(recBox);

      const deadlineBox = this.el("div", "exec-card");
      deadlineBox.appendChild(
        this.el("div", "exec-card-title", "KNOWN UPCOMING DEADLINES")
      );
      if (knownDeadlines.length === 0) {
        deadlineBox.appendChild(
          this.el(
            "div",
            "exec-card-body",
            "No tasks currently have assigned due dates."
          )
        );
      } else {
        for (const t of knownDeadlines) {
          deadlineBox.appendChild(
            this.el("div", "exec-card-meta", `${t.dueDate} — ${t.title}`)
          );
        }
      }
      this.contentEl.appendChild(deadlineBox);

      if (typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window)) {
        const syncBox = this.el("div", "exec-card");
        syncBox.append(
          this.el("div", "exec-card-title", "CLOUD MEMORY SYNCHRONIZATION"),
          this.el(
            "div",
            "exec-card-meta",
            "Import any earlier browser IndexedDB records into your authenticated cloud workspace."
          )
        );
        const importBtn = document.createElement("button");
        importBtn.type = "button";
        importBtn.className = "hud-btn";
        importBtn.textContent = "[ IMPORT LOCAL INDEXEDDB TO CLOUD ]";
        const statusEl = this.el("div", "exec-card-meta", "");
        importBtn.addEventListener("click", async () => {
          try {
            const localAdapter = new IndexedDbMemoryAdapter();
            const localRecords = await localAdapter.loadAll();
            if (localRecords.length === 0) {
              statusEl.textContent = "No local IndexedDB records found to import.";
              return;
            }
            const cloudAdapter = new CloudApiMemoryAdapter();
            const res = await cloudAdapter.importBatch(localRecords);
            await this.intelligence.reloadFromStorage();
            statusEl.textContent = `Imported ${res.importedCount} record(s), skipped ${res.skippedOlderCount}, conflicts: ${res.conflicts.length}.`;
          } catch (err: unknown) {
            statusEl.textContent =
              err instanceof Error ? err.message : "Cloud import failed.";
          }
        });
        const row = this.el("div", "exec-action-row");
        row.appendChild(importBtn);
        syncBox.append(row, statusEl);
        this.contentEl.appendChild(syncBox);
      }
      return;
    }

    if (this.activeTab === "projects") {
      if (projects.length === 0) {
        this.contentEl.appendChild(
          this.el("div", "exec-empty", "No projects recorded yet.")
        );
        return;
      }
      for (const proj of projects) {
        const card = this.el("div", "exec-card");
        card.append(
          this.el(
            "div",
            "exec-card-title",
            `${proj.name} // ${proj.status.toUpperCase()} (PRIORITY: ${proj.priority.toUpperCase()})`
          ),
          this.el("div", "exec-card-body", proj.description)
        );
        const projTasks = tasks.filter(
          (t) => t.projectName?.toLowerCase() === proj.name.toLowerCase()
        );
        const projDecisions = decisions.filter(
          (d) => d.relatedProject?.toLowerCase() === proj.name.toLowerCase()
        );
        card.appendChild(
          this.el(
            "div",
            "exec-card-meta",
            `Target: ${proj.targetDate ?? "UNKNOWN"} | Tasks: ${projTasks.length} | Decisions: ${projDecisions.length} | Milestones: ${proj.milestones.length}`
          )
        );
        if (proj.milestones.length > 0) {
          for (const ms of proj.milestones) {
            card.appendChild(
              this.el(
                "div",
                "exec-card-meta",
                `${ms.completed ? "[DONE]" : "[OPEN]"} ${ms.title}`
              )
            );
          }
        }
        this.contentEl.appendChild(card);
      }
      return;
    }

    if (this.activeTab === "tasks") {
      const form = this.el("div", "exec-form-row");
      const input = document.createElement("input");
      input.type = "text";
      input.className = "command-input";
      input.placeholder = "ADD TASK TITLE...";
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "hud-btn active";
      addBtn.textContent = "[ + ADD TASK ]";
      addBtn.addEventListener("click", async () => {
        const title = input.value.trim();
        if (!title) return;
        await this.intelligence.tasks.createTask({
          title,
          source: "command_center_ui",
        });
        input.value = "";
        this.intelligence.notifyChanged();
        await this.render();
      });
      form.append(input, addBtn);
      this.contentEl.appendChild(form);

      if (tasks.length === 0) {
        this.contentEl.appendChild(
          this.el("div", "exec-empty", "No tasks recorded yet.")
        );
        return;
      }

      for (const task of tasks) {
        const card = this.el("div", "exec-card");
        card.append(
          this.el(
            "div",
            "exec-card-title",
            `${task.title} [${task.status.toUpperCase()}]`
          ),
          this.el(
            "div",
            "exec-card-meta",
            `Project: ${task.projectName ?? "UNASSIGNED"} | Priority: ${task.priority.toUpperCase()} | Due: ${task.dueDate ?? "UNKNOWN"}`
          )
        );
        const actions = this.el("div", "exec-action-row");
        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "hud-btn";
        toggleBtn.textContent =
          task.status === "completed" ? "[ REOPEN ]" : "[ COMPLETE ]";
        toggleBtn.addEventListener("click", async () => {
          await this.intelligence.tasks.updateTask(task.id, {
            status: task.status === "completed" ? "pending" : "completed",
          });
          this.intelligence.notifyChanged();
          await this.render();
        });
        actions.appendChild(toggleBtn);
        card.appendChild(actions);
        this.contentEl.appendChild(card);
      }
      return;
    }

    if (this.activeTab === "goals") {
      if (goals.length === 0) {
        this.contentEl.appendChild(
          this.el("div", "exec-empty", "No goals recorded yet.")
        );
        return;
      }
      for (const goal of goals) {
        const card = this.el("div", "exec-card");
        card.append(
          this.el(
            "div",
            "exec-card-title",
            `${goal.title} [${goal.category.toUpperCase()}]`
          ),
          this.el("div", "exec-card-body", goal.description),
          this.el(
            "div",
            "exec-card-meta",
            `Status: ${goal.progressStatus} | Target: ${goal.targetDate ?? "UNKNOWN"} | Projects: ${goal.relatedProjects.join(", ") || "NONE"}`
          )
        );
        this.contentEl.appendChild(card);
      }
      return;
    }

    if (this.activeTab === "decisions") {
      if (decisions.length === 0) {
        this.contentEl.appendChild(
          this.el("div", "exec-empty", "No decisions recorded yet.")
        );
        return;
      }
      for (const dec of decisions) {
        const card = this.el("div", "exec-card");
        card.append(
          this.el("div", "exec-card-title", dec.title),
          this.el("div", "exec-card-body", dec.chosenDirection),
          this.el(
            "div",
            "exec-card-meta",
            `Project: ${dec.relatedProject ?? "GENERAL"} | Recorded: ${dec.dateRecorded.slice(0, 10)} | ${dec.confirmed ? "CONFIRMED" : "PENDING"}`
          )
        );
        this.contentEl.appendChild(card);
      }
      return;
    }

    // Daily Briefing tab
    const briefCard = this.el("div", "exec-card");
    briefCard.append(
      this.el("div", "exec-card-title", "DAILY EXECUTIVE BRIEFING"),
      this.el("div", "exec-card-body", briefing.spokenSummary)
    );
    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "hud-btn active";
    speakBtn.textContent = "[ SPEAK BRIEFING ]";
    speakBtn.addEventListener("click", () => {
      this.onSpeakBriefing?.(briefing.spokenSummary);
    });
    const btnRow = this.el("div", "exec-action-row");
    btnRow.appendChild(speakBtn);
    briefCard.appendChild(btnRow);
    this.contentEl.appendChild(briefCard);

    if (blockers.filter((b) => b.status === "open").length > 0) {
      const bCard = this.el("div", "exec-card");
      bCard.appendChild(this.el("div", "exec-card-title", "OPEN BLOCKERS"));
      for (const b of blockers.filter((x) => x.status === "open")) {
        bCard.appendChild(
          this.el(
            "div",
            "exec-card-meta",
            `${b.description}${b.relatedProject ? ` (${b.relatedProject})` : ""}`
          )
        );
      }
      this.contentEl.appendChild(bCard);
    }
  }

  private statCard(label: string, val: string): HTMLElement {
    const card = this.el("div", "exec-stat-card");
    card.append(
      this.el("div", "exec-stat-val", val),
      this.el("div", "exec-stat-label", label)
    );
    return card;
  }

  private el(tag: string, className: string, text?: string): HTMLElement {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
}
