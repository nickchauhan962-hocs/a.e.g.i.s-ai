import type {
  ExecutiveBlocker,
  ExecutivePriority,
  ExecutiveProject,
  ExecutiveTask,
  PriorityRecommendation,
} from "./types";

const PRIORITY_WEIGHTS: Record<ExecutivePriority, number> = {
  critical: 50,
  high: 35,
  medium: 20,
  low: 10,
  unknown: 0,
};

export class PriorityRecommendationService {
  public recommendNext(params: {
    projects: ExecutiveProject[];
    tasks: ExecutiveTask[];
    blockers: ExecutiveBlocker[];
    todayIso?: string;
  }): PriorityRecommendation {
    const todayIso = params.todayIso ?? new Date().toISOString().slice(0, 10);
    const activeTasks = params.tasks.filter((t) => t.status !== "completed");

    if (activeTasks.length === 0) {
      const openBlockers = params.blockers.filter((b) => b.status === "open");
      if (openBlockers.length > 0) {
        return {
          reason: `You have no recorded pending tasks, but ${openBlockers.length} open blocker${openBlockers.length === 1 ? "" : "s"} (${openBlockers[0].description}). Resolving that blocker is the clearest next move.`,
          needsClarification: false,
          rankedCandidates: [],
        };
      }
      return {
        reason:
          "You don't have any recorded pending tasks yet. Tell me what you're trying to finish on your active projects, and we'll prioritize it.",
        needsClarification: true,
        clarificationQuestion:
          "Which outcome or task should we add and prioritize first?",
        rankedCandidates: [],
      };
    }

    const projectByName = new Map<string, ExecutiveProject>();
    for (const p of params.projects) {
      projectByName.set(p.name.toLowerCase(), p);
    }

    // Check how many incomplete tasks depend on another task
    const dependencyTargets = new Map<string, number>();
    for (const t of activeTasks) {
      for (const dep of t.dependencies) {
        const key = dep.toLowerCase();
        dependencyTargets.set(key, (dependencyTargets.get(key) ?? 0) + 1);
      }
    }

    const ranked = activeTasks.map((task) => {
      let score = 0;
      const factors: string[] = [];

      // 1. Explicit owner/task priority
      const pWeight = PRIORITY_WEIGHTS[task.priority];
      if (pWeight > 0) {
        score += pWeight;
        factors.push(`${task.priority} priority`);
      }

      // 2. Deadline urgency (only when actual dueDate exists)
      if (task.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(task.dueDate)) {
        if (task.dueDate < todayIso) {
          score += 45;
          factors.push(`overdue (${task.dueDate})`);
        } else if (task.dueDate === todayIso) {
          score += 35;
          factors.push("due today");
        } else {
          score += 12;
          factors.push(`due ${task.dueDate}`);
        }
      }

      // 3. In-progress momentum
      if (task.status === "in_progress") {
        score += 15;
        factors.push("already in progress");
      }

      // 4. Unblocking downstream tasks
      const blocksCount = dependencyTargets.get(task.title.toLowerCase()) ?? 0;
      if (blocksCount > 0) {
        score += 25 * blocksCount;
        factors.push(
          `unblocks ${blocksCount} dependent task${blocksCount === 1 ? "" : "s"}`
        );
      }

      // 5. Project priority / status impact
      if (task.projectName) {
        const proj = projectByName.get(task.projectName.toLowerCase());
        if (proj) {
          const projWeight = PRIORITY_WEIGHTS[proj.priority];
          if (projWeight > 0) {
            score += Math.round(projWeight * 0.5);
            factors.push(`${proj.name} (${proj.priority} project)`);
          } else if (proj.status === "active") {
            score += 5;
            factors.push(`active project ${proj.name}`);
          }
        }
      }

      // 6. Penalize blocked tasks unless no unblocked alternative exists
      if (task.status === "blocked") {
        score -= 40;
        factors.push("currently blocked");
      }

      return { task, score, factors };
    });

    ranked.sort((a, b) => b.score - a.score);
    const top = ranked[0];
    const runnerUp = ranked[1];

    // If multiple tasks exist and none have differentiating priority/deadlines/dependencies
    const hasDifferentiatingEvidence =
      top.factors.some(
        (f) =>
          f.includes("priority") ||
          f.includes("due") ||
          f.includes("overdue") ||
          f.includes("unblocks") ||
          f.includes("in progress")
      ) && (!runnerUp || top.score > runnerUp.score);

    if (activeTasks.length > 1 && !hasDifferentiatingEvidence) {
      const names = activeTasks
        .slice(0, 3)
        .map((t) => `"${t.title}"`)
        .join(", ");
      return {
        recommendedTask: top.task,
        reason: `You have ${activeTasks.length} pending tasks (${names}) without assigned priorities or due dates, so there isn't enough evidence to pick one automatically.`,
        needsClarification: true,
        clarificationQuestion: `Which of these matters most right now: ${names}?`,
        rankedCandidates: ranked,
      };
    }

    const factorSummary =
      top.factors.length > 0
        ? top.factors.join(", ")
        : "it's your single active task";

    return {
      recommendedTask: top.task,
      reason: `You have ${activeTasks.length} active task${activeTasks.length === 1 ? "" : "s"}. "${top.task.title}" is the strongest next candidate because of ${factorSummary}. I recommend completing that first.`,
      needsClarification: false,
      rankedCandidates: ranked,
    };
  }
}
