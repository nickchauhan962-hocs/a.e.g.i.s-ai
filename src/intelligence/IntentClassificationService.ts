import type { IntentClassification, IntentType, MemoryCategory } from "./types";

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "are",
  "but",
  "not",
  "you",
  "your",
  "with",
  "that",
  "this",
  "what",
  "have",
  "from",
  "they",
  "will",
  "about",
  "would",
  "there",
  "their",
  "which",
  "when",
  "were",
  "can",
  "how",
  "why",
  "who",
  "should",
  "could",
]);

export class IntentClassificationService {
  public classify(rawInput: string): IntentClassification {
    const lower = rawInput.trim().toLowerCase();
    const keywords = Array.from(
      new Set(
        lower
          .split(/[^a-z0-9._-]+/)
          .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
      )
    );

    const hasAnaphoricReference =
      /\b(that project|that idea|earlier|yesterday|last decision|previous decision|we decided|what we discussed)\b/.test(
        lower
      );

    const requestsAuthorizationCheck =
      /\b(send|email|message|delete|remove file|rm |purchase|buy|pay|publish|deploy|push to github|modify production|lock|shutdown|restart)\b/.test(
        lower
      );

    let intent: IntentType = "general_conversation";
    let targetsCategory: MemoryCategory | undefined;

    if (
      /\b(who am i|what do you know about me|tell me about myself|my profile|who is your owner)\b/.test(
        lower
      )
    ) {
      intent = "identity_query";
      targetsCategory = "owner_profile";
    } else if (
      /\b(what is your purpose|what are you|who are you|your mission|your responsibilities)\b/.test(
        lower
      )
    ) {
      intent = "mission_query";
    } else if (/\b(forget|erase|remove from memory|delete memory)\b/.test(lower)) {
      intent = "memory_forget";
    } else if (
      /\b(update my profile|change my name|my name is actually|actually i am|correction:)\b/.test(
        lower
      )
    ) {
      intent = "memory_update";
      targetsCategory = "owner_profile";
    } else if (
      /\b(remember|save this|note this|keep in mind|record this decision|remember that)\b/.test(
        lower
      )
    ) {
      intent = "memory_store";
      if (/\b(decision|decided)\b/.test(lower)) targetsCategory = "decisions";
      else if (/\b(goal|objective|target)\b/.test(lower)) targetsCategory = "goals";
      else if (/\b(project|building|app|idea)\b/.test(lower)) targetsCategory = "projects";
      else if (/\b(never|don't ever|constraint|rule)\b/.test(lower))
        targetsCategory = "constraints";
      else if (/\b(prefer|preference|style)\b/.test(lower))
        targetsCategory = "preferences";
    } else if (
      /\b(what are my (current )?goals|what projects am i|what am i (currently )?building|what are we building|what did we decide|last decision|previous decision|what do you remember)\b/.test(
        lower
      )
    ) {
      intent = "memory_recall";
      if (/\b(decision|decided)\b/.test(lower)) targetsCategory = "decisions";
      else if (/\b(goal|goals)\b/.test(lower)) targetsCategory = "goals";
      else if (/\b(project|projects|building)\b/.test(lower))
        targetsCategory = "projects";
    } else if (requestsAuthorizationCheck) {
      intent = "action_request";
    } else if (
      /\b(i'm stuck|im stuck|stuck with|debug|error|issue|problem|not working|how do i fix|what am i missing)\b/.test(
        lower
      )
    ) {
      intent = "problem_solving";
    } else if (
      /\b(what should i (do|prioritize)|which option|should i|recommend|challenge my idea|prepare a plan|help me decide|tradeoff|compare)\b/.test(
        lower
      )
    ) {
      intent = "decision_support";
    } else if (
      /\b(research|explain|how does|what is|why does|analyze|compare|verify)\b/.test(
        lower
      )
    ) {
      intent = "knowledge_research";
    }

    return {
      intent,
      keywords,
      hasAnaphoricReference,
      requestsAuthorizationCheck,
      targetsCategory,
    };
  }
}
