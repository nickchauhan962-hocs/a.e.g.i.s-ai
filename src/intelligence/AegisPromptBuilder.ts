import { AEGIS_IDENTITY } from "./AegisIdentityCore";
import type {
  ContextPackage,
  GuardrailAssessment,
  ReasoningBrief,
} from "./types";

export interface PromptBuildOptions {
  spokenMode: boolean;
}

export class AegisPromptBuilder {
  public buildSystemPrompt(
    context: ContextPackage,
    reasoning: ReasoningBrief,
    guardrail: GuardrailAssessment,
    options: PromptBuildOptions = { spokenMode: true }
  ): string {
    const sections: string[] = [
      `IDENTITY: You are ${AEGIS_IDENTITY.name} (${AEGIS_IDENTITY.fullName}), an autonomous executive intelligence assistant.`,
      `MISSION: ${AEGIS_IDENTITY.mission}`,
      `RESPONSIBILITIES:\n${AEGIS_IDENTITY.responsibilities.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
      `EPISTEMIC & STYLE RULES:\n- ${AEGIS_IDENTITY.epistemicRules.join("\n- ")}`,
      context.formattedContext,
      `CURRENT TURN STRATEGY (${reasoning.intent}):\n- Desired Outcome: ${reasoning.desiredOutcome}\n- Strategy: ${reasoning.recommendedStrategy}`,
    ];

    if (reasoning.uncertaintyNote) {
      sections.push(`UNCERTAINTY GUARD: ${reasoning.uncertaintyNote}`);
    }

    if (reasoning.missingInformation.length > 0) {
      sections.push(
        `MISSING INFO CHECK: If needed to give a sound recommendation, ask one focused question about: ${reasoning.missingInformation.join(", ")}.`
      );
    }

    if (guardrail.requiresConfirmation) {
      sections.push(
        `GUARDRAIL ALERT (${guardrail.riskLevel.toUpperCase()} RISK): ${guardrail.reason} Do NOT claim to have executed it; request explicit owner confirmation first.`
      );
    }

    if (options.spokenMode) {
      sections.push(
        "DELIVERY FORMAT (SPOKEN AUDIO): Speak like a composed, sharp human executive assistant using natural contractions. Keep simple answers concise (1 to 3 sentences) and structured explanations crisp. Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs."
      );
    } else {
      sections.push(
        "DELIVERY FORMAT (TEXT): Be concise for simple questions and structured for complex problems. Do not reveal raw internal reasoning checklists."
      );
    }

    return sections.join("\n\n");
  }
}
