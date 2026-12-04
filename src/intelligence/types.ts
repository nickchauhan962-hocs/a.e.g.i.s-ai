export type MemoryCategory =
  | "owner_profile"
  | "preferences"
  | "goals"
  | "projects"
  | "tasks"
  | "blockers"
  | "episodic"
  | "working"
  | "decisions"
  | "constraints";

export type ConfidenceLevel = "confirmed" | "inferred" | "pending_clarification";

export interface MemoryRecord {
  id: string;
  category: MemoryCategory;
  key: string;
  value: string;
  summary: string;
  confidence: ConfidenceLevel;
  source: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryStorageAdapter {
  loadAll(): Promise<MemoryRecord[]>;
  upsert(record: MemoryRecord): Promise<void>;
  remove(id: string): Promise<boolean>;
}

export interface OwnerProfile {
  preferredName: string;
  professionalIdentity: string;
  roleAndOrg: string;
  skills: string[];
  goals: string[];
  activeProjects: string[];
  longTermAmbitions: string[];
  workingPreferences: string[];
  communicationPreferences: string[];
  responsibilities: string[];
  confirmedContext: string[];
  constraints: string[];
}

export type IntentType =
  | "identity_query"
  | "mission_query"
  | "memory_store"
  | "memory_update"
  | "memory_forget"
  | "memory_recall"
  | "decision_support"
  | "problem_solving"
  | "knowledge_research"
  | "action_request"
  | "general_conversation";

export interface IntentClassification {
  intent: IntentType;
  keywords: string[];
  hasAnaphoricReference: boolean;
  requestsAuthorizationCheck: boolean;
  targetsCategory?: MemoryCategory;
}

export interface MemoryConflict {
  recordId: string;
  category: MemoryCategory;
  key: string;
  existingValue: string;
  incomingValue: string;
  existingUpdatedAt: string;
}

export interface ContextPackage {
  ownerSummary: string;
  relevantMemories: MemoryRecord[];
  activeWorkingContext: string[];
  conflicts: MemoryConflict[];
  formattedContext: string;
}

export interface GuardrailAssessment {
  allowedWithoutConfirmation: boolean;
  requiresConfirmation: boolean;
  riskLevel: "low" | "medium" | "high";
  reason: string;
  actionSummary?: string;
  reversible: boolean;
}

export interface ReasoningBrief {
  intent: IntentType;
  desiredOutcome: string;
  missingInformation: string[];
  recommendedStrategy: string;
  uncertaintyNote?: string;
}

export interface PreTurnOutcome {
  intent: IntentClassification;
  guardrail: GuardrailAssessment;
  context: ContextPackage;
  reasoning: ReasoningBrief;
  systemPrompt: string;
  /**
   * Set only when deterministic guardrail confirmation, conflict clarification,
   * or direct offline/memory acknowledgement must be returned immediately
   * without executing an unauthorized action or silently overwriting memory.
   */
  directReply?: string;
  storedMemories: MemoryRecord[];
}

export type ExecutivePriority = "critical" | "high" | "medium" | "low" | "unknown";
export type ProjectStatus = "active" | "paused" | "completed" | "blocked" | "unknown";
export type TaskStatus = "pending" | "in_progress" | "completed" | "blocked";
export type BlockerStatus = "open" | "resolved";

export interface ProjectMilestone {
  title: string;
  completed: boolean;
  completedAt?: string;
}

export interface ExecutiveProject {
  id: string;
  name: string;
  description: string;
  objective: string;
  status: ProjectStatus;
  priority: ExecutivePriority;
  startDate?: string;
  targetDate?: string;
  milestones: ProjectMilestone[];
  relatedDecisions: string[];
  outstandingBlockers: string[];
  updatedAt: string;
}

export interface ExecutiveTask {
  id: string;
  title: string;
  description: string;
  projectId?: string;
  projectName?: string;
  priority: ExecutivePriority;
  status: TaskStatus;
  dueDate?: string;
  createdAt: string;
  completedAt?: string;
  dependencies: string[];
  notes: string;
}

export interface ExecutiveGoal {
  id: string;
  title: string;
  description: string;
  category: "short_term" | "long_term" | "unknown";
  targetOutcome: string;
  targetDate?: string;
  progressStatus: string;
  relatedProjects: string[];
  updatedAt: string;
}

export interface ExecutiveDecision {
  id: string;
  title: string;
  context: string;
  chosenDirection: string;
  alternativesConsidered: string[];
  reasoningSummary: string;
  dateRecorded: string;
  relatedProject?: string;
  confirmed: boolean;
}

export interface ExecutiveBlocker {
  id: string;
  description: string;
  relatedProject?: string;
  relatedTask?: string;
  impact: string;
  status: BlockerStatus;
  suggestedResolution?: string;
  dateIdentified: string;
}

export interface PriorityRecommendation {
  recommendedTask?: ExecutiveTask;
  reason: string;
  needsClarification: boolean;
  clarificationQuestion?: string;
  rankedCandidates: Array<{
    task: ExecutiveTask;
    score: number;
    factors: string[];
  }>;
}

export interface DailyBriefing {
  generatedAt: string;
  activeProjects: ExecutiveProject[];
  outstandingPriorities: ExecutiveTask[];
  tasksDueToday: ExecutiveTask[];
  overdueTasks: ExecutiveTask[];
  tasksWithoutDueDate: ExecutiveTask[];
  pendingDecisions: ExecutiveDecision[];
  openBlockers: ExecutiveBlocker[];
  recommendation: PriorityRecommendation;
  spokenSummary: string;
}
