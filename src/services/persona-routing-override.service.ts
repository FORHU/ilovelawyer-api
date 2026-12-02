import { modelPolicy, OPENAI_MODELS } from "./ai-model-policy.service";
import HttpError from "../utils/http-error";
import { RoutingMode } from "@prisma/client";
import { assertModelAllowedForPersona, blocksDeepSeek, isDeepSeekModel } from "../constants/ai-model-policy.constants";
import { supportTenant } from "../lib/support-tenant";
import PersonaRoutingOverrideRepo from "../repositories/persona-routing-override.repository";
import SecurityAuditSvc from "./security-audit.service";

export interface PersonaRoutingOverrideDto {
  persona: string;
  routingMode: RoutingMode;
  manualPinnedModel: string | null;
  toolOverrides: Record<string, string> | null;
  reasoningEffort: string | null;
  updatedAt: string;
  updatedById: string | null;
}

interface OverrideRow {
  persona: string;
  routingMode: RoutingMode;
  manualPinnedModel: string | null;
  toolOverrides: unknown;
  reasoningEffort: string | null;
  tenantCode?: string;
}

function isManageablePersona(row: OverrideRow): boolean {
  // "auto" is chat-wonder's internal fallback for an untagged turn. It is not a
  // configurable persona, so legacy rows must never reach Admin or chat-wonder's cache.
  return row.persona !== "auto";
}

/** Apply current policy to persisted overrides written by an earlier Admin version.
 * reasoningEffort has no DeepSeek-policy interaction, so it passes through unchanged. */
function effectiveOverride(row: OverrideRow) {
  const tools = row.toolOverrides as Record<string, string> | null;
  if (!blocksDeepSeek(row.persona, row.tenantCode)) {
    return { routingMode: row.routingMode, manualPinnedModel: row.manualPinnedModel, toolOverrides: tools, reasoningEffort: row.reasoningEffort };
  }
  const blockedPin = isDeepSeekModel(row.manualPinnedModel);
  const allowedTools = Object.entries(tools ?? {}).filter(([, model]) => !isDeepSeekModel(model));
  return {
    routingMode: blockedPin ? RoutingMode.AUTO : row.routingMode,
    manualPinnedModel: blockedPin ? null : row.manualPinnedModel,
    toolOverrides: allowedTools.length ? Object.fromEntries(allowedTools) : null,
    reasoningEffort: row.reasoningEffort,
  };
}

function toDto(row: OverrideRow & {
  updatedAt: Date;
  updatedById: string | null;
}): PersonaRoutingOverrideDto {
  return {
    persona: row.persona,
    ...effectiveOverride(row),
    updatedAt: row.updatedAt.toISOString(),
    updatedById: row.updatedById,
  };
}

export default class PersonaRoutingOverrideSvc {
  /** The admin settings page: every persona that has ever been overridden. A persona with no row
   * is implicitly AUTO and isn't listed here — chat-wonder-v2-api's own env-var fallback covers it. */
  static async listForAdmin(): Promise<PersonaRoutingOverrideDto[]> {
    const rows = await PersonaRoutingOverrideRepo.listAll();
    return rows.filter(isManageablePersona).map(toDto);
  }

  /** What chat-wonder-v2-api polls on its cache-refresh timer (api-key guarded, not session
   * guarded — there is no human in this request). Same rows, same shape, just the public read. */
  static async listForChatWonder(): Promise<PersonaRoutingOverrideDto[]> {
    const rows = await PersonaRoutingOverrideRepo.listAll();
    return rows.filter(isManageablePersona).map(toDto);
  }

  static async listTenantsForChatWonder() {
    const rows = await PersonaRoutingOverrideRepo.listTenantSnapshot();
    return rows.filter(isManageablePersona).map(row => ({ ...row, ...effectiveOverride(row) }));
  }

  static async update(
    persona: string,
    input: { routingMode: RoutingMode; manualPinnedModel?: string | null; toolOverrides?: Record<string, string> | null; reasoningEffort?: string | null },
    updatedById: string,
  ): Promise<PersonaRoutingOverrideDto> {
    if (input.routingMode === "MANUAL" && !input.manualPinnedModel) {
      throw new ManualPinRequiredError(persona);
    }
    const tenant = supportTenant.getStore();
    assertModelAllowedForPersona(persona, input.manualPinnedModel, tenant);
    for (const model of Object.values(input.toolOverrides ?? {})) {
      assertModelAllowedForPersona(persona, model, tenant);
    }

    const policy = tenant ? await modelPolicy(tenant) : { clients: OPENAI_MODELS, lawyers: OPENAI_MODELS };
    const approved = persona.startsWith("intake") ? policy.clients : persona.startsWith("legal") ? policy.lawyers : policy.clients.filter(model => policy.lawyers.includes(model));
    if ([input.manualPinnedModel, ...Object.values(input.toolOverrides ?? {})].some(model => model && !approved.includes(model))) throw new HttpError("Model is not approved for this audience", 400);
    const before = await PersonaRoutingOverrideRepo.find(persona);
    const updated = await PersonaRoutingOverrideRepo.upsert(
      persona,
      {
        routingMode: input.routingMode,
        manualPinnedModel: input.routingMode === "MANUAL" ? (input.manualPinnedModel ?? null) : null,
        toolOverrides: input.toolOverrides ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
      },
      updatedById,
    );

    await SecurityAuditSvc.record({
      action: "admin.persona_routing_override.updated",
      actorId: updatedById,
      organizationId: null,
      targetType: "persona_routing_override",
      targetId: persona,
      payload: {
        from: before ? { routingMode: before.routingMode, manualPinnedModel: before.manualPinnedModel } : null,
        to: { routingMode: updated.routingMode, manualPinnedModel: updated.manualPinnedModel },
      },
    });

    return toDto(updated);
  }
}

export class ManualPinRequiredError extends Error {
  constructor(persona: string) {
    super(`"${persona}" needs manualPinnedModel to switch to MANUAL.`);
    this.name = "ManualPinRequiredError";
  }
}
