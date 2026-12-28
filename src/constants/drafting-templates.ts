import type { TenantCode } from "../types/tenant-code";

/**
 * The lawyer app's "Draft a document" menu (PH lawyer features plan, feature 11). Each template
 * names the chat-wonder drafting tool that writes it and the details it asks for. The menu sends a
 * request through the case chat (POST /api/my-cases/:caseId/drafts) that forces that tool on the
 * first model call (chat-wonder's draft_request), so drafting reuses the chat's document grounding,
 * tools and generated-document storage.
 *
 * PH only for now. FORM templates map to chat-wonder's DOCUMENT_TEMPLATES (generate_legal_document)
 * and their field names are that template's; PLEADING templates go to draft_pleading, whose PH
 * outlines are chat-wonder's PH_PLEADING_OUTLINES. test/drafting-templates.spec.ts keeps both lists
 * in step with what chat-wonder accepts.
 */
export type DraftingArea = "lettersAndAffidavits" | "contracts" | "civilPleadings" | "criminal" | "motions";

/** What the API fills a field with from the case, before the lawyer edits it. */
export type CaseField = "caseTitle" | "court" | "plaintiffs" | "defendants";

export interface DraftingField {
  /** The tool's argument name (a DOCUMENT_TEMPLATES field, or a draft_pleading argument). */
  name: string;
  required: boolean;
  multiline?: boolean;
  caseField?: CaseField;
}

export interface DraftingTemplate {
  key: string;
  area: DraftingArea;
  kind: "FORM" | "PLEADING";
  tool: "generate_legal_document" | "draft_pleading";
  /** chat-wonder's DOCUMENT_TEMPLATES key, for a FORM. */
  documentType?: string;
  /** draft_pleading's pleading_type, for a PLEADING (a PH_PLEADING_OUTLINES key). */
  pleadingType?: string;
  /** The template's name in English, for the instruction sent to the AI. The app shows its own
   * translated name (drafting.templates.<key>). */
  name: string;
  fields: DraftingField[];
}

const PLEADING_FIELDS = (respondingTo: boolean): DraftingField[] => [
  { name: "court", required: false, caseField: "court" },
  { name: "case_title", required: false, caseField: "caseTitle" },
  { name: "case_number", required: false },
  ...(respondingTo ? [{ name: "responding_to", required: false }] : []),
  { name: "case_facts", required: true, multiline: true },
  { name: "grounds", required: true, multiline: true },
  { name: "relief_sought", required: false, multiline: true },
];

const PH_TEMPLATES: DraftingTemplate[] = [
  {
    key: "ph-affidavit-of-loss", area: "lettersAndAffidavits", kind: "FORM", tool: "generate_legal_document",
    documentType: "affidavit_of_loss", name: "Affidavit of Loss",
    fields: [
      { name: "affiant_name", required: true, caseField: "plaintiffs" },
      { name: "affiant_address", required: false },
      { name: "item_lost", required: true },
      { name: "date_lost", required: true },
      { name: "circumstances", required: true, multiline: true },
      { name: "purpose", required: false },
    ],
  },
  {
    key: "ph-demand-letter", area: "lettersAndAffidavits", kind: "FORM", tool: "generate_legal_document",
    documentType: "demand_letter", name: "Demand Letter",
    fields: [
      { name: "sender_name", required: true, caseField: "plaintiffs" },
      { name: "sender_address", required: false },
      { name: "recipient_name", required: true, caseField: "defendants" },
      { name: "recipient_address", required: false },
      { name: "amount", required: true },
      { name: "reason", required: true, multiline: true },
      { name: "deadline_days", required: true },
      { name: "reference_number", required: false },
    ],
  },
  {
    key: "ph-authorization-letter", area: "lettersAndAffidavits", kind: "FORM", tool: "generate_legal_document",
    documentType: "authorization_letter", name: "Authorization Letter",
    fields: [
      { name: "authorizer_name", required: true, caseField: "plaintiffs" },
      { name: "authorizer_address", required: false },
      { name: "authorized_person", required: true },
      { name: "authorized_person_address", required: false },
      { name: "purpose", required: true, multiline: true },
      { name: "valid_until", required: false },
      { name: "specific_documents", required: false },
    ],
  },
  {
    key: "ph-special-power-of-attorney", area: "contracts", kind: "FORM", tool: "generate_legal_document",
    documentType: "power_of_attorney", name: "Special Power of Attorney",
    fields: [
      { name: "principal_name", required: true, caseField: "plaintiffs" },
      { name: "principal_address", required: false },
      { name: "attorney_name", required: true },
      { name: "attorney_address", required: false },
      { name: "powers_granted", required: true, multiline: true },
      { name: "duration", required: false },
      { name: "property_details", required: false, multiline: true },
    ],
  },
  {
    key: "ph-promissory-note", area: "contracts", kind: "FORM", tool: "generate_legal_document",
    documentType: "promissory_note", name: "Promissory Note",
    fields: [
      { name: "borrower_name", required: true, caseField: "defendants" },
      { name: "lender_name", required: true, caseField: "plaintiffs" },
      { name: "principal_amount", required: true },
      { name: "due_date", required: true },
      { name: "interest_rate", required: false },
      { name: "payment_schedule", required: false },
      { name: "collateral", required: false },
    ],
  },
  {
    key: "ph-lease-contract", area: "contracts", kind: "FORM", tool: "generate_legal_document",
    documentType: "lease_contract", name: "Contract of Lease",
    fields: [
      { name: "lessor_name", required: true, caseField: "plaintiffs" },
      { name: "lessee_name", required: true, caseField: "defendants" },
      { name: "property_address", required: true },
      { name: "monthly_rent", required: true },
      { name: "lease_term", required: true },
      { name: "security_deposit", required: false },
      { name: "advance_payment", required: false },
      { name: "utilities_arrangement", required: false },
      { name: "restrictions", required: false, multiline: true },
    ],
  },
  { key: "ph-complaint", area: "civilPleadings", kind: "PLEADING", tool: "draft_pleading", pleadingType: "complaint", name: "Complaint", fields: PLEADING_FIELDS(false) },
  { key: "ph-answer", area: "civilPleadings", kind: "PLEADING", tool: "draft_pleading", pleadingType: "answer", name: "Answer", fields: PLEADING_FIELDS(true) },
  { key: "ph-position-paper", area: "civilPleadings", kind: "PLEADING", tool: "draft_pleading", pleadingType: "position_paper", name: "Position Paper", fields: PLEADING_FIELDS(true) },
  { key: "ph-complaint-affidavit", area: "criminal", kind: "PLEADING", tool: "draft_pleading", pleadingType: "complaint_affidavit", name: "Complaint-Affidavit", fields: PLEADING_FIELDS(false) },
  { key: "ph-motion", area: "motions", kind: "PLEADING", tool: "draft_pleading", pleadingType: "motion", name: "Motion", fields: PLEADING_FIELDS(true) },
  { key: "ph-motion-for-reconsideration", area: "motions", kind: "PLEADING", tool: "draft_pleading", pleadingType: "motion_for_reconsideration", name: "Motion for Reconsideration", fields: PLEADING_FIELDS(true) },
];

const TEMPLATES_BY_TENANT: Partial<Record<TenantCode, DraftingTemplate[]>> = { PH: PH_TEMPLATES };

export function draftingTemplatesFor(tenantCode: TenantCode | string | null | undefined): DraftingTemplate[] {
  return TEMPLATES_BY_TENANT[tenantCode as TenantCode] ?? [];
}

export function findDraftingTemplate(tenantCode: TenantCode | string | null | undefined, key: string): DraftingTemplate | undefined {
  return draftingTemplatesFor(tenantCode).find((t) => t.key === key);
}

/** Longest value one field may hold. */
export const DRAFT_FIELD_MAX_CHARS = 8000;
