/** Feature 11.1: every PH drafting template maps to a drafting tool chat-wonder actually has, with
 * the field names that tool takes. chat-wonder's lists are copied here from
 * resources/functions/user_functions.py (DOCUMENT_TEMPLATES, draft_pleading's arguments and
 * PH_PLEADING_OUTLINES); change both together. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { draftingTemplatesFor, findDraftingTemplate } from "../src/constants/drafting-templates";
import { caseValues, draftDisplayText, draftInstruction } from "../src/services/drafting.service";

const CHAT_WONDER_DOCUMENT_TEMPLATES: Record<string, { required: string[]; optional: string[] }> = {
  affidavit_of_loss: { required: ["affiant_name", "item_lost", "date_lost", "circumstances"], optional: ["affiant_address", "purpose"] },
  demand_letter: { required: ["sender_name", "recipient_name", "amount", "reason", "deadline_days"], optional: ["sender_address", "recipient_address", "reference_number"] },
  power_of_attorney: { required: ["principal_name", "attorney_name", "powers_granted"], optional: ["principal_address", "attorney_address", "duration", "property_details"] },
  authorization_letter: { required: ["authorizer_name", "authorized_person", "purpose"], optional: ["authorizer_address", "authorized_person_address", "valid_until", "specific_documents"] },
  promissory_note: { required: ["borrower_name", "lender_name", "principal_amount", "due_date"], optional: ["interest_rate", "payment_schedule", "collateral"] },
  lease_contract: { required: ["lessor_name", "lessee_name", "property_address", "monthly_rent", "lease_term"], optional: ["security_deposit", "advance_payment", "utilities_arrangement", "restrictions"] },
};
const DRAFT_PLEADING_ARGS = { required: ["case_facts", "grounds"], optional: ["relief_sought", "responding_to", "court", "case_title", "case_number"] };
const PH_PLEADING_OUTLINES = ["complaint", "answer", "complaint_affidavit", "position_paper", "motion", "motion_for_reconsideration"];

describe("PH drafting templates (feature 11.1)", () => {
  const ph = draftingTemplatesFor("PH");

  it("ships the six forms and the six pleadings, PH only", () => {
    expect(ph.filter((t) => t.kind === "FORM")).to.have.length(6);
    expect(ph.filter((t) => t.kind === "PLEADING").map((t) => t.pleadingType)).to.have.members(PH_PLEADING_OUTLINES);
    expect(draftingTemplatesFor("UK")).to.deep.equal([]);
    expect(draftingTemplatesFor("KR")).to.deep.equal([]);
    expect(new Set(ph.map((t) => t.key)).size).to.equal(ph.length);
  });

  it("every form maps to a chat-wonder document type with exactly its fields", () => {
    for (const t of ph.filter((x) => x.kind === "FORM")) {
      expect(t.tool, t.key).to.equal("generate_legal_document");
      const cw = CHAT_WONDER_DOCUMENT_TEMPLATES[t.documentType ?? ""];
      expect(cw, t.key).to.exist;
      expect(t.fields.filter((f) => f.required).map((f) => f.name), t.key).to.have.members(cw.required);
      expect(t.fields.filter((f) => !f.required).map((f) => f.name), t.key).to.have.members(cw.optional);
    }
    expect(new Set(ph.filter((x) => x.kind === "FORM").map((t) => t.documentType))).to.have.property("size", 6);
  });

  it("every pleading goes to draft_pleading with its arguments and an outline", () => {
    for (const t of ph.filter((x) => x.kind === "PLEADING")) {
      expect(t.tool, t.key).to.equal("draft_pleading");
      expect(PH_PLEADING_OUTLINES, t.key).to.include(t.pleadingType);
      for (const f of t.fields) expect([...DRAFT_PLEADING_ARGS.required, ...DRAFT_PLEADING_ARGS.optional], `${t.key}.${f.name}`).to.include(f.name);
      expect(t.fields.filter((f) => f.required).map((f) => f.name), t.key).to.have.members(DRAFT_PLEADING_ARGS.required);
    }
  });

  it("prefills from the case: title, court and parties by side", () => {
    const values = caseValues({
      caseName: "Dela Cruz v. Santos",
      jurisdiction: "RTC Branch 10, Makati",
      parties: [
        { name: "Juan Dela Cruz", designation: "Petitioner / Plaintiff" },
        { name: "Maria Santos", designation: "Respondent / Defendant" },
        { name: "Pedro Reyes", designation: "Respondent / Defendant" },
      ],
    });
    expect(values).to.deep.equal({ caseTitle: "Dela Cruz v. Santos", court: "RTC Branch 10, Makati", plaintiffs: "Juan Dela Cruz", defendants: "Maria Santos, Pedro Reyes" });
  });

  it("the instruction names the tool, the type and every filled field", () => {
    const template = findDraftingTemplate("PH", "ph-demand-letter")!;
    const text = draftInstruction(template, { sender_name: "Juan", recipient_name: "Maria", amount: "50,000", reason: "Unpaid rent", deadline_days: "15" });
    expect(text).to.contain('generate_legal_document tool with document_type "demand_letter"');
    expect(text).to.contain("- Sender name: Juan");
    expect(text).to.contain("- Deadline days: 15");
    expect(text).not.to.contain("Reference number");
    const pleading = draftInstruction(findDraftingTemplate("PH", "ph-answer")!, { case_facts: "F", grounds: "G" });
    expect(pleading).to.contain('draft_pleading tool with pleading_type "answer"');
    expect(pleading.startsWith("Draft an Answer")).to.equal(true);
    expect(text.startsWith("Draft a Demand Letter")).to.equal(true);
  });

  it("the chat's line names the document and the details, without the tool", () => {
    const template = findDraftingTemplate("PH", "ph-affidavit-of-loss")!;
    const shown = draftDisplayText(template, { affiant_name: "Juan", item_lost: "Driver licence", date_lost: "Dec 20", circumstances: "On a jeepney" });
    expect(shown.split("\n")[0]).to.equal("Draft an Affidavit of Loss");
    expect(shown).to.contain("- Item lost: Driver licence");
    expect(shown).not.to.match(/generate_legal_document|document_type|affidavit_of_loss|___/);
  });
});
