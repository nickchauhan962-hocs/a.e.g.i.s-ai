import type { ExecutiveBlockerService } from "./ExecutiveBlockerService";
import type { ExecutiveDecisionService } from "./ExecutiveDecisionService";
import type { ExecutiveProjectService } from "./ExecutiveProjectService";
import type { ExecutiveTaskService } from "./ExecutiveTaskService";
import type { PriorityRecommendationService } from "./PriorityRecommendationService";
import type { DailyBriefing } from "./types";

export class ExecutiveBriefingService {
  private projects: ExecutiveProjectService;
  private tasks: ExecutiveTaskService;
  private decisions: ExecutiveDecisionService;
  private blockers: ExecutiveBlockerService;
  private recommender: PriorityRecommendationService;

  constructor(
    projects: ExecutiveProjectService,
    tasks: ExecutiveTaskService,
    decisions: ExecutiveDecisionService,
    blockers: ExecutiveBlockerService,
    recommender: PriorityRecommendationService
  ) {
    this.projects = projects;
    this.tasks = tasks;
    this.decisions = decisions;
    this.blockers = blockers;
    this.recommender = recommender;
  }

  public async buildDailyBriefing(
    todayIso = new Date().toISOString().slice(0, 10)
  ): Promise<DailyBriefing> {
    const [allProjects, allTasks, allDecisions, openBlockers] =
      await Promise.all([
        this.projects.listProjects(),
        this.tasks.listTasks(),
        this.decisions.listDecisions(),
        this.blockers.listBlockers("open"),
      ]);

    const activeProjects = allProjects.filter((p) => p.status !== "completed");
    const tasksDueToday = this.tasks.getTasksDueToday(allTasks, todayIso);
    const overdueTasks = this.tasks.getOverdueTasks(allTasks, todayIso);
    const tasksWithoutDueDate = this.tasks.getTasksWithoutDueDate(allTasks);
    const pendingDecisions = allDecisions.filter((d) => !d.confirmed);

    const recommendation = this.recommender.recommendNext({
      projects: allProjects,
      tasks: allTasks,
      blockers: openBlockers,
      todayIso,
    });

    const outstandingPriorities = recommendation.rankedCandidates
      .slice(0, 3)
      .map((c) => c.task);

    const parts: string[] = [];

    if (activeProjects.length > 0) {
      parts.push(
        `Active projects: ${activeProjects.map((p) => `${p.name} (${p.status})`).join(", ")}.`
      );
    } else {
      parts.push("No active projects recorded.");
    }

    if (overdueTasks.length > 0) {
      parts.push(
        `Overdue tasks: ${overdueTasks.map((t) => `${t.title} (due ${t.dueDate})`).join(", ")}.`
      );
    } else {
      parts.push("No overdue tasks.");
    }

    if (tasksDueToday.length > 0) {
      parts.push(
        `Due today: ${tasksDueToday.map((t) => t.title).join(", ")}.`
      );
    } else {
      parts.push("No tasks with a due date for today.");
    }

    if (outstandingPriorities.length > 0) {
      parts.push(
        `Top outstanding tasks: ${outstandingPriorities.map((t) => `${t.title}${t.dueDate ? ` (due ${t.dueDate})` : ""}`).join(", ")}.`
      );
    } else {
      parts.push("No pending tasks recorded.");
    }

    if (pendingDecisions.length > 0) {
      parts.push(
        `Pending decisions: ${pendingDecisions.map((d) => d.title).join(", ")}.`
      );
    } else {
      parts.push("No pending decisions.");
    }

    if (openBlockers.length > 0) {
      parts.push(
        `Known blockers: ${openBlockers.map((b) => b.description).join("; ")}.`
      );
    } else {
      parts.push("No open blockers recorded.");
    }

    parts.push(
      recommendation.needsClarification && recommendation.clarificationQuestion
        ? `${recommendation.reason} ${recommendation.clarificationQuestion}`
        : recommendation.reason
    );

    return {
      generatedAt: new Date().toISOString(),
      activeProjects,
      outstandingPriorities,
      tasksDueToday,
      overdueTasks,
      tasksWithoutDueDate,
      pendingDecisions,
      openBlockers,
      recommendation,
      spokenSummary: parts.join(" "),
    };
  }
}
