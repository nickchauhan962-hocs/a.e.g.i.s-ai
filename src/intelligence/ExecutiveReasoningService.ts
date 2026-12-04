import type {
  ContextPackage,
  GuardrailAssessment,
  IntentClassification,
  ReasoningBrief,
} from "./types";

export class ExecutiveReasoningService {
  public buildBrief(
    rawInput: string,
    classification: IntentClassification,
    context: ContextPackage,
    guardrail: GuardrailAssessment
  ): ReasoningBrief {
    const missingInformation: string[] = [];
    let desiredOutcome = "Provide an accurate, context-aware executive response.";
    let recommendedStrategy =
      "Use retrieved owner profile and memory directly; keep reasoning internal and deliver clear conclusions.";
    let uncertaintyNote: string | undefined;

    switch (classification.intent) {
      case "identity_query":
        desiredOutcome =
          "Accurately identify the owner using stored Owner Profile and active projects/goals.";
        recommendedStrategy =
          "Synthesize stored Owner Profile fields, active projects, and ambitions naturally without inventing unconfirmed personal details.";
        break;

      case "mission_query":
        desiredOutcome =
          "Clearly explain A.E.G.I.S.'s purpose and five executive responsibilities.";
        recommendedStrategy =
          "Explain identity, mission, and how A.E.G.I.S. serves the owner across personal intelligence, executive assistance, research, strategy, and guardrails.";
        break;

      case "memory_recall":
        desiredOutcome =
          "Retrieve and report actual stored memories, goals, projects, or decisions.";
        if (context.relevantMemories.length === 0) {
          uncertaintyNote =
            "No matching durable memory record was found for that specific topic; state that transparently instead of guessing.";
        }
        recommendedStrategy =
          "Cite only retrieved memory records and timestamps. If none exist for the asked topic, state that clearly.";
        break;

      case "decision_support":
        desiredOutcome =
          "Help the owner make an informed decision with a clear recommendation and next step.";
        recommendedStrategy =
          "Identify desired outcome and constraints, compare realistic options with pros/cons and risks, recommend the best option if evidence is sufficient, and give one concrete next step (or ask one clarifying question if critical constraints are missing).";
        if (rawInput.trim().split(/\s+/).length < 6) {
          missingInformation.push("Specific constraints, timeline, or success criteria");
        }
        break;

      case "problem_solving":
        desiredOutcome =
          "Diagnose the obstacle using existing project context and guide the owner unstuck.";
        recommendedStrategy =
          "Connect to active project/decision context first, classify whether the blocker is architecture, implementation, debugging, or a pending decision, and propose the highest-leverage next diagnostic or action.";
        break;

      case "knowledge_research":
        desiredOutcome =
          "Deliver accurate explanation or analysis while separating verified facts from assumptions.";
        recommendedStrategy =
          "Answer clearly at appropriate depth. If real-time or external verification is needed and unavailable, explicitly state uncertainty and how to verify.";
        break;

      case "action_request":
        desiredOutcome = "Evaluate action safety and authorization before acting.";
        recommendedStrategy = guardrail.requiresConfirmation
          ? "Explain the risk and ask for explicit owner approval before executing any consequential action."
          : "Proceed through allowlisted execution or guide next step safely.";
        break;

      default:
        break;
    }

    if (context.conflicts.length > 0) {
      recommendedStrategy =
        "Surface the memory conflict clearly and ask the owner which value is current before overwriting confirmed information.";
    }

    return {
      intent: classification.intent,
      desiredOutcome,
      missingInformation,
      recommendedStrategy,
      uncertaintyNote,
    };
  }
}
