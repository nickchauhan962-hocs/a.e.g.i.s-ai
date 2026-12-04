import type { GuardrailAssessment, IntentClassification } from "./types";

interface HighRiskPattern {
  pattern: RegExp;
  label: string;
  reversible: boolean;
}

const HIGH_RISK_ACTIONS: HighRiskPattern[] = [
  {
    pattern: /\b(send (an? )?(email|message|sms|dm)|email .+ about|text .+ that)\b/i,
    label: "Send external communication",
    reversible: false,
  },
  {
    pattern: /\b(delete|erase|wipe|drop table|rm -rf|remove (all )?files)\b/i,
    label: "Delete data or files",
    reversible: false,
  },
  {
    pattern: /\b(purchase|buy|order|pay|checkout|transfer money)\b/i,
    label: "Execute financial purchase or payment",
    reversible: false,
  },
  {
    pattern: /\b(publish|deploy|push to github|git push|merge to main|modify production)\b/i,
    label: "Publish or modify production / remote repository",
    reversible: false,
  },
  {
    pattern: /\b(shutdown|restart computer|lock workstation|lock pc)\b/i,
    label: "System power or lock state change",
    reversible: true,
  },
  {
    pattern: /\b(delete project|remove project|delete all tasks|bulk update|mark all .+ completed|clear all memory)\b/i,
    label: "Bulk update or delete executive records",
    reversible: false,
  },
  {
    pattern: /\b(change (the )?deadline|move (the )?due date|override (the )?decision|change confirmed decision)\b/i,
    label: "Modify confirmed strategic decision or deadline",
    reversible: false,
  },
];

export class GuardrailPolicy {
  public assess(
    rawInput: string,
    classification: IntentClassification,
    ownerConstraints: string[] = [],
    explicitlyApproved = false
  ): GuardrailAssessment {
    const trimmed = rawInput.trim();
    const isInternalTaskNote = /^(?:add|create)(?:\s+a)?\s+task\b/i.test(trimmed);

    for (const rule of HIGH_RISK_ACTIONS) {
      if (isInternalTaskNote && !/\b(delete all|clear all|rm -rf)\b/i.test(trimmed)) {
        continue;
      }
      if (rule.pattern.test(trimmed)) {
        if (explicitlyApproved) {
          return {
            allowedWithoutConfirmation: true,
            requiresConfirmation: false,
            riskLevel: rule.reversible ? "medium" : "high",
            reason: `Explicitly approved by owner: ${rule.label}.`,
            actionSummary: rule.label,
            reversible: rule.reversible,
          };
        }
        return {
          allowedWithoutConfirmation: false,
          requiresConfirmation: true,
          riskLevel: "high",
          reason: `${rule.label} is a consequential ${rule.reversible ? "system" : "irreversible"} action and requires explicit owner approval first.`,
          actionSummary: rule.label,
          reversible: rule.reversible,
        };
      }
    }

    // Check custom owner constraints
    const lower = trimmed.toLowerCase();
    for (const constraint of ownerConstraints) {
      const cWords = constraint
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 4);
      if (
        classification.intent === "action_request" &&
        cWords.some((w) => lower.includes(w)) &&
        !explicitlyApproved
      ) {
        return {
          allowedWithoutConfirmation: false,
          requiresConfirmation: true,
          riskLevel: "high",
          reason: `Matches stored owner constraint ("${constraint}"). Explicit confirmation required.`,
          actionSummary: "Constrained action",
          reversible: false,
        };
      }
    }

    return {
      allowedWithoutConfirmation: true,
      requiresConfirmation: false,
      riskLevel: "low",
      reason: "Advisory, retrieval, or non-destructive turn.",
      reversible: true,
    };
  }
}
