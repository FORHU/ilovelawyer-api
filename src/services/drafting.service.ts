import CaseSvc from "./case.service";
import ChatSvc from "./chat.service";
import ChatRepo from "../repositories/chat.repository";
import OrganizationRepo from "../repositories/organization.repository";
import CaseAccess from "../utils/case-access";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import type { WorkspaceScope } from "../utils/workspace";
import type { TenantCode } from "../types/tenant-code";
import type { DraftRequest } from "../types/draft-request";
import {
  DRAFT_FIELD_MAX_CHARS,
  draftingTemplatesFor,
  findDraftingTemplate,
  type CaseField,
  type DraftingTemplate,
} from "../constants/drafting-templates";


const PLAINTIFF = /petitioner|plaintiff|complainant|client/i;
const DEFENDANT = /respondent|defendant|accused|opposing/i;

function prettyField(name: string): string {
  return name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** The case's own values for a template's case fields, for the form to start from. */
export function caseValues(caseRecord: { caseName: string; jurisdiction: string | null; parties?: { name: string; designation: string }[] }): Record<CaseField, string> {
  const parties = caseRecord.parties ?? [];
  const names = (match: RegExp) => parties.filter((p) => match.test(p.designation)).map((p) => p.name).join(", ");
  return {
    caseTitle: caseRecord.caseName ?? "",
    court: caseRecord.jurisdiction ?? "",
    plaintiffs: names(PLAINTIFF),
    defendants: names(DEFENDANT),
  };
}

/** What to draft and with which details, shared by the model's instruction and the chat's line. */
function draftLines(template: DraftingTemplate, fields: Record<string, string>): { what: string; lines: string[] } {
  const article = /^[aeiou]/i.test(template.name) ? "an" : "a";
  const what = template.kind === "FORM" ? `${article} ${template.name}` : `${article} ${template.name} for filing in this case`;
  const lines = template.fields
    .filter((f) => fields[f.name]?.trim())
    .map((f) => `- ${prettyField(f.name)}: ${fields[f.name].trim()}`);
  return { what, lines };
}

/** What the model reads: the tool to use, the document type and the lawyer's details. The forced
 * tool call fills its arguments from these lines. */
export function draftInstruction(template: DraftingTemplate, fields: Record<string, string>): string {
  const { what, lines } = draftLines(template, fields);
  const toolArgs = template.kind === "FORM" ? `document_type "${template.documentType}"` : `pleading_type "${template.pleadingType}"`;
  return [
    `Draft ${what}. Use the ${template.tool} tool with ${toolArgs} and these details:`,
    ...lines,
    "Use the case documents for any detail not given here, and leave a blank (___) where neither has it.",
  ].join("\n");
}

/** What the lawyer sees as their own message in the chat: the request and their details, without
 * the instructions meant for the model (tool names, document type keys). */
export function draftDisplayText(template: DraftingTemplate, fields: Record<string, string>): string {
  const { what, lines } = draftLines(template, fields);
  return [`Draft ${what}`, ...lines].join("\n");
}

/** The lawyer app's "Draft a document" menu (PH lawyer features plan, feature 11). */
export default class DraftingSvc {
  /** GET /api/drafting-templates: the workspace's site's templates. Empty outside PH for now. */
  static list(tenantCode: TenantCode) {
    return draftingTemplatesFor(tenantCode).map(({ key, area, kind, fields }) => ({ key, area, kind, fields }));
  }

  /** GET /api/my-cases/:caseId/drafts/case-values: what the form prefills from the case. */
  static async caseValues(caseId: string, scope: WorkspaceScope, userId: string) {
    const caseRecord = await CaseSvc.getById(caseId, scope, userId);
    return caseValues(caseRecord as unknown as Parameters<typeof caseValues>[0]);
  }

  /**
   * POST /api/my-cases/:caseId/drafts. Posts the draft request as a chat turn in the case (a new
   * consultation unless one of the case's is named), with draft_request so chat-wonder's first
   * model call uses the template's tool. The lawyer watches it arrive in the chat, and the
   * generated document card appears as it does today, with its text kept (MessageGeneratedDocument.content).
   */
  static async request(
    scope: WorkspaceScope,
    tenantCode: TenantCode,
    userId: string,
    caseId: string,
    input: { templateKey: string; fields: Record<string, string>; documentIds?: string[]; consultationId?: string; uiLanguage?: string },
  ): Promise<{ consultationId: string; messageId: string }> {
    const template = findDraftingTemplate(tenantCode, input.templateKey);
    if (!template) throw new HttpError("Unknown drafting template", 400, "UNKNOWN_TEMPLATE");
    const caseRecord = await CaseSvc.getById(caseId, scope, userId);
    await CaseAccess.assertCanContribute(caseId, userId);

    const known = new Set(template.fields.map((f) => f.name));
    const unknown = Object.keys(input.fields ?? {}).filter((name) => !known.has(name));
    if (unknown.length) throw new HttpError(`Unknown field: ${unknown[0]}`, 400);
    const fromCase = caseValues(caseRecord as unknown as Parameters<typeof caseValues>[0]);
    const fields: Record<string, string> = {};
    for (const field of template.fields) {
      const given = input.fields?.[field.name];
      const value = (typeof given === "string" ? given : field.caseField ? fromCase[field.caseField] : "").trim();
      if (value.length > DRAFT_FIELD_MAX_CHARS) throw new HttpError(`${field.name} is too long`, 400);
      if (value) fields[field.name] = value;
    }
    const missing = template.fields.filter((f) => f.required && !fields[f.name]).map((f) => f.name);
    if (missing.length) throw new HttpError(`Missing required fields: ${missing.join(", ")}`, 400, "MISSING_FIELDS");

    let consultationId = input.consultationId;
    if (consultationId) {
      const consultation = await ChatRepo.findConsultationWithCase(consultationId);
      if (!consultation || consultation.caseId !== caseId) throw new HttpError("Consultation not found", 404);
    } else {
      consultationId = (await ChatSvc.createConsultation(scope, userId, template.name, caseId)).id;
    }

    const draftRequest: DraftRequest = {
      templateKey: template.key,
      tool: template.tool,
      ...(template.documentType ? { document_type: template.documentType } : {}),
      ...(template.pleadingType ? { pleading_type: template.pleadingType } : {}),
      fields,
    };
    const result = await ChatSvc.enqueueChatGeneration(
      scope,
      tenantCode,
      userId,
      consultationId,
      "",
      draftInstruction(template, fields),
      undefined,
      undefined,
      caseId,
      input.documentIds,
      { uiLanguage: input.uiLanguage, draftRequest, displayText: draftDisplayText(template, fields) },
    );
    // Ids only: never a field value, which is case content.
    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "draft.request", payload: { templateKey: template.key, consultationId } })
      .catch((err) => logger.warn("draft.request audit not written", { err, caseId }));
    return { consultationId, messageId: result.messageId };
  }
}
