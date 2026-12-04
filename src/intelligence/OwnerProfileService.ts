import type { AegisMemoryService } from "./AegisMemoryService";
import type { MemoryConflict, OwnerProfile } from "./types";

const INITIAL_CONFIRMED_PROFILE: OwnerProfile = {
  preferredName: "Nick",
  professionalIdentity: "Digital Marketing Engineer",
  roleAndOrg: "Digital Marketing Engineer",
  skills: [
    "AI",
    "Software Development",
    "Automation",
    "SEO",
    "Digital Products",
    "Product Building",
  ],
  goals: [
    "Build AI-powered products",
    "Develop an independent technology business",
  ],
  activeProjects: ["A.E.G.I.S."],
  longTermAmbitions: [
    "Building AI-powered products",
    "Developing an independent technology business",
  ],
  workingPreferences: [],
  communicationPreferences: [
    "Direct, composed, practical executive assistance without robotic filler",
  ],
  responsibilities: [],
  confirmedContext: [
    "Preferred name: Nick",
    "Professional background: Digital Marketing Engineer",
    "Current major project: A.E.G.I.S.",
  ],
  constraints: [],
};

export class OwnerProfileService {
  private memory: AegisMemoryService;
  private seeded = false;

  constructor(memory: AegisMemoryService) {
    this.memory = memory;
  }

  public async ensureSeeded(): Promise<void> {
    await this.memory.init();
    if (this.seeded) return;

    const existingProfileRecords = this.memory.getByCategory("owner_profile");
    if (existingProfileRecords.length === 0) {
      await this.memory.upsertMemory({
        id: "owner_profile:preferred_name",
        category: "owner_profile",
        key: "preferred_name",
        value: INITIAL_CONFIRMED_PROFILE.preferredName,
        summary: `Preferred name: ${INITIAL_CONFIRMED_PROFILE.preferredName}`,
        confidence: "confirmed",
        source: "owner_initial_confirmed",
        forceOverwrite: false,
      });

      await this.memory.upsertMemory({
        id: "owner_profile:professional_identity",
        category: "owner_profile",
        key: "professional_identity",
        value: INITIAL_CONFIRMED_PROFILE.professionalIdentity,
        summary: `Professional background: ${INITIAL_CONFIRMED_PROFILE.professionalIdentity}`,
        confidence: "confirmed",
        source: "owner_initial_confirmed",
        forceOverwrite: false,
      });

      await this.memory.upsertMemory({
        id: "owner_profile:skills_and_interests",
        category: "owner_profile",
        key: "skills_and_interests",
        value: INITIAL_CONFIRMED_PROFILE.skills.join(", "),
        summary: `Professional interests & skills: ${INITIAL_CONFIRMED_PROFILE.skills.join(", ")}`,
        confidence: "confirmed",
        source: "owner_initial_confirmed",
        forceOverwrite: false,
      });

      await this.memory.upsertMemory({
        id: "owner_profile:long_term_direction",
        category: "owner_profile",
        key: "long_term_direction",
        value: INITIAL_CONFIRMED_PROFILE.longTermAmbitions.join("; "),
        summary: `Long-term direction: ${INITIAL_CONFIRMED_PROFILE.longTermAmbitions.join("; ")}`,
        confidence: "confirmed",
        source: "owner_initial_confirmed",
        forceOverwrite: false,
      });
    }

    // Seed initial confirmed project if none exist yet
    if (this.memory.getByCategory("projects").length === 0) {
      await this.memory.upsertMemory({
        id: "projects:aegis",
        category: "projects",
        key: "A.E.G.I.S.",
        value:
          "Autonomous Executive Guardrail & Intelligence System — active major project.",
        summary: "Current major project: A.E.G.I.S.",
        confidence: "confirmed",
        source: "owner_initial_confirmed",
        tags: ["aegis", "ai", "executive-assistant"],
      });
    }

    if (this.memory.getByCategory("goals").length === 0) {
      await this.memory.upsertMemory({
        id: "goals:ai_products_business",
        category: "goals",
        key: "long_term_ai_product_business",
        value:
          "Build AI-powered products and develop an independent technology business.",
        summary:
          "Goal: Build AI-powered products and develop an independent technology business.",
        confidence: "confirmed",
        source: "owner_initial_confirmed",
        tags: ["ai", "business", "products"],
      });
    }

    this.seeded = true;
  }

  public async getProfile(): Promise<OwnerProfile> {
    await this.ensureSeeded();

    const byKey = new Map(
      this.memory.getByCategory("owner_profile").map((r) => [r.key, r.value])
    );
    const projects = this.memory.getByCategory("projects").map((r) => r.key);
    const goals = this.memory.getByCategory("goals").map((r) => r.value);
    const prefs = this.memory.getByCategory("preferences").map((r) => r.value);
    const constraints = this.memory.getByCategory("constraints").map((r) => r.value);

    const skillsRaw =
      byKey.get("skills_and_interests") ?? INITIAL_CONFIRMED_PROFILE.skills.join(", ");
    const ambitionsRaw =
      byKey.get("long_term_direction") ??
      INITIAL_CONFIRMED_PROFILE.longTermAmbitions.join("; ");

    return {
      preferredName:
        byKey.get("preferred_name") ?? INITIAL_CONFIRMED_PROFILE.preferredName,
      professionalIdentity:
        byKey.get("professional_identity") ??
        INITIAL_CONFIRMED_PROFILE.professionalIdentity,
      roleAndOrg:
        byKey.get("role_and_org") ??
        byKey.get("professional_identity") ??
        INITIAL_CONFIRMED_PROFILE.roleAndOrg,
      skills: skillsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      goals,
      activeProjects: projects,
      longTermAmbitions: ambitionsRaw
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean),
      workingPreferences: prefs,
      communicationPreferences: INITIAL_CONFIRMED_PROFILE.communicationPreferences,
      responsibilities: this.memory
        .getByCategory("episodic")
        .slice(0, 3)
        .map((r) => r.summary),
      confirmedContext: this.memory
        .getByCategory("owner_profile")
        .map((r) => r.summary),
      constraints,
    };
  }

  public async updateField(
    key: string,
    value: string,
    options: { forceOverwrite?: boolean; source?: string } = {}
  ): Promise<{ updated: boolean; conflict?: MemoryConflict }> {
    await this.ensureSeeded();
    const res = await this.memory.upsertMemory({
      category: "owner_profile",
      key,
      value,
      summary: `${key.replace(/_/g, " ")}: ${value}`,
      confidence: "confirmed",
      source: options.source ?? "owner_explicit_update",
      forceOverwrite: options.forceOverwrite ?? false,
    });
    if (res.conflict) {
      return { updated: false, conflict: res.conflict };
    }
    return { updated: true };
  }

  public formatCompactOwnerSummary(profile: OwnerProfile): string {
    const parts = [
      `Owner: ${profile.preferredName}`,
      `Background: ${profile.professionalIdentity}`,
      profile.skills.length > 0
        ? `Interests/Skills: ${profile.skills.join(", ")}`
        : "",
      profile.activeProjects.length > 0
        ? `Active Projects: ${profile.activeProjects.join(", ")}`
        : "",
      profile.longTermAmbitions.length > 0
        ? `Long-term Direction: ${profile.longTermAmbitions.join("; ")}`
        : "",
      profile.constraints.length > 0
        ? `Owner Constraints: ${profile.constraints.join("; ")}`
        : "",
    ].filter(Boolean);
    return parts.join(" | ");
  }
}
