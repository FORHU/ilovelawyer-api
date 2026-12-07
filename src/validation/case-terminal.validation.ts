import Joi from "joi";
import { PROCEDURE_SOURCE_KINDS } from "../utils/procedure-link";

const RISK_SEVERITIES = ["FATAL", "MAJOR", "UNVERIFIED", "MISSING_EVIDENCE", "DEADLINE"];
const RISK_STATUSES = ["OPEN", "CONFIRMED", "ACCEPTED"];
const CONFIDENCE_LEVELS = ["LOW", "MEDIUM", "HIGH"];
const TIMELINE_SOURCES = ["AI", "LAWYER", "CALENDAR"];
const FINDING_CATEGORIES = ["LEGAL_ISSUE", "WEAKNESS", "STRENGTH", "ATTACK_STRATEGY", "DEFENSE_STRATEGY"];
const FINDING_TAGS = [
  "CONTESTED",
  "BRIEFING",
  "OPEN",
  "RESOLVED",
  "MATERIAL",
  "MINOR",
  "CLOSED",
  "STRONG",
  "MODERATE",
  "READY",
  "DRAFTING",
  "BLOCKED",
  "ANSWERED",
  "PARTIAL",
  "UNANSWERED",
];
const DAMAGE_KINDS = ["DAMAGE", "REMEDY"];
const PRIVILEGE_STATUSES = ["NONE", "ATTORNEY_CLIENT", "WORK_PRODUCT"];
const HEARSAY_CATEGORIES = [
  "DIRECT_EVIDENCE",
  "BUSINESS_RECORD",
  "PRESENT_SENSE_IMPRESSION",
  "EXCITED_UTTERANCE",
  "OTHER_EXCEPTION",
  "NOT_APPLICABLE",
];
const CASE_EDGE_RELATION_TYPES = ["SUPPORTS", "CONTRADICTS", "CITES", "PROVES", "REFUTES", "SPONSORS"];
const GRAPH_VIEW_TYPES = ["timeline", "witnesses", "contradictions", "issues"];
const DECISION_STATUSES = ["ACTIVE", "DISPUTED", "SUPERSEDED"];
const THEORY_STANCES = ["ASSERTS", "DENIES"];
const ANNOTATION_TARGET_TYPES = ["NODE", "EDGE", "DECISION", "CHUNK"];
const ANNOTATION_KINDS = ["NOTE", "DISPUTE", "ALTERNATIVE_READING"];

export const createTimelineSchema = Joi.object({
  title: Joi.string().required(),
  occurredOn: Joi.date().iso().optional().allow(null),
  description: Joi.string().allow("").optional(),
  status: Joi.string().valid("completed", "pending", "active").optional(),
  source: Joi.string()
    .valid(...TIMELINE_SOURCES)
    .optional(),
  documentId: Joi.string().optional().allow(null),
  chunkId: Joi.string().optional().allow(null),
  pageNumber: Joi.number().integer().min(1).optional().allow(null),
});

export const updateTimelineSchema = Joi.object({
  title: Joi.string().optional(),
  occurredOn: Joi.date().iso().optional().allow(null),
  description: Joi.string().allow("").optional(),
  status: Joi.string().valid("completed", "pending", "active").optional(),
  source: Joi.string()
    .valid(...TIMELINE_SOURCES)
    .optional(),
  documentId: Joi.string().optional().allow(null),
  chunkId: Joi.string().optional().allow(null),
  pageNumber: Joi.number().integer().min(1).optional().allow(null),
}).min(1);

export const createRiskSchema = Joi.object({
  title: Joi.string().required(),
  description: Joi.string().allow("").optional(),
  severity: Joi.string()
    .valid(...RISK_SEVERITIES)
    .required(),
  status: Joi.string()
    .valid(...RISK_STATUSES)
    .optional(),
  ownerUserId: Joi.string().optional().allow(null),
  documentId: Joi.string().optional().allow(null),
  chunkId: Joi.string().optional().allow(null),
  pageNumber: Joi.number().integer().min(1).optional().allow(null),
  confidence: Joi.string()
    .valid(...CONFIDENCE_LEVELS)
    .optional()
    .allow(null),
});

export const updateRiskSchema = Joi.object({
  title: Joi.string().optional(),
  description: Joi.string().allow("").optional(),
  severity: Joi.string()
    .valid(...RISK_SEVERITIES)
    .optional(),
  status: Joi.string()
    .valid(...RISK_STATUSES)
    .optional(),
  ownerUserId: Joi.string().optional().allow(null),
  documentId: Joi.string().optional().allow(null),
  chunkId: Joi.string().optional().allow(null),
  pageNumber: Joi.number().integer().min(1).optional().allow(null),
  confidence: Joi.string()
    .valid(...CONFIDENCE_LEVELS)
    .optional()
    .allow(null),
}).min(1);

export const upsertMatrixSchema = Joi.object({
  authenticity: Joi.string().optional(),
  admissibility: Joi.string().optional(),
  probative: Joi.string().optional(),
  originalFile: Joi.boolean().optional(),
  needsVerify: Joi.boolean().optional(),
  notes: Joi.string().allow("").optional(),
  privilegeStatus: Joi.string()
    .valid(...PRIVILEGE_STATUSES)
    .optional(),
  hearsayCategory: Joi.string()
    .valid(...HEARSAY_CATEGORIES)
    .optional(),
  sponsoringWitnessId: Joi.string().optional().allow(null),
}).min(1);

export const addCustodyEventSchema = Joi.object({
  custodianName: Joi.string().required(),
  action: Joi.string().required(),
  occurredAt: Joi.date().iso().required(),
  notes: Joi.string().allow("").optional(),
});

export const checkCitationSchema = Joi.object({
  quotedText: Joi.string().required(),
  citedReference: Joi.string().optional(),
  sourceUrl: Joi.string().optional(),
  officialText: Joi.string().optional(),
  legalRagId: Joi.string().optional(),
  pinpoint: Joi.string().optional(),
});

const authorityStance = Joi.string().valid("STATUTE", "ON_POINT", "ADVERSE");

export const createAuthoritySchema = Joi.object({
  kind: Joi.string().valid("STATUTE", "CASE").required(),
  stance: authorityStance.required(),
  title: Joi.string().trim().required(),
  subtitle: Joi.string().trim().allow(null, "").optional(),
  citation: Joi.string().trim().allow(null, "").optional(),
  rationale: Joi.string().trim().allow(null, "").optional(),
  findingId: Joi.string().allow(null).optional(),
});

// Same convention as updateCitationSchema below: a field left out is kept, "" or null clears it.
// The title can't be emptied — it's what the row is.
export const updateAuthoritySchema = Joi.object({
  stance: authorityStance.optional(),
  title: Joi.string().trim().optional(),
  subtitle: Joi.string().trim().allow(null, "").optional(),
  citation: Joi.string().trim().allow(null, "").optional(),
  rationale: Joi.string().trim().allow(null, "").optional(),
  findingId: Joi.string().allow(null).optional(),
}).min(1);

// A field left out is kept as-is; "" or null clears it (the edit form sends every field, so a
// lawyer emptying the pinpoint or reference box actually removes it). The quote itself can't be
// emptied — a citation with no quoted text isn't a citation.
export const updateCitationSchema = Joi.object({
  quotedText: Joi.string().trim().min(1).optional(),
  citedReference: Joi.string().allow("", null).optional(),
  sourceUrl: Joi.string().allow("", null).optional(),
  officialText: Joi.string().allow("", null).optional(),
  pinpoint: Joi.string().allow("", null).optional(),
}).min(1);

export const createDeadlineSchema = Joi.object({
  ruleCode: Joi.string().required(),
  triggerDate: Joi.string().required(),
  serviceMethod: Joi.string().optional(),
  sourceTimelineEventId: Joi.string().optional(),
});

export const confirmDeadlineSchema = Joi.object({
  confirmed: Joi.boolean().required(),
  note: Joi.string().optional(),
});

export const createProcedureItemSchema = Joi.object({
  kind: Joi.string().required(),
  label: Joi.string().required(),
  notes: Joi.string().optional(),
  // Where a to-do sent over from another panel ("To checklist") came from, e.g. the finding or
  // document it was raised on — shown as the item's source, same as an AI item's.
  sourceLabel: Joi.string().max(200).optional().allow(null, ""),
  // The item it was sent from, so the to-do can tick itself once that item is fixed
  // (utils/procedure-link.ts). sourceKey is a witness need's key and only applies to WITNESS_NEED.
  // SCENE to-dos are only raised by scene generation (CaseReconstructionSvc), never sent from a panel.
  sourceKind: Joi.string()
    .valid(...PROCEDURE_SOURCE_KINDS.filter((kind) => kind !== "SCENE"))
    .optional(),
  sourceId: Joi.string().max(64).when("sourceKind", { is: Joi.exist(), then: Joi.required(), otherwise: Joi.forbidden() }),
  sourceKey: Joi.string()
    .max(64)
    .when("sourceKind", { is: "WITNESS_NEED", then: Joi.required(), otherwise: Joi.forbidden() }),
});

export const updateProcedureItemSchema = Joi.object({
  done: Joi.boolean().optional(),
  notes: Joi.string().optional(),
  label: Joi.string().optional(),
}).min(1);

export const setConfidentialSchema = Joi.object({
  confidential: Joi.boolean().required(),
});

export const grantAccessSchema = Joi.object({
  userId: Joi.string().required(),
  permission: Joi.string().valid("VIEW", "EDIT", "ADMIN").required(),
});

export const shareLookupSchema = Joi.object({
  email: Joi.string().trim().email().max(254).required(),
});

export const regenerateFindingsSchema = Joi.object({
  category: Joi.string().valid("LEGAL_ISSUE", "WEAKNESS", "STRENGTH", "ATTACK_STRATEGY", "DEFENSE_STRATEGY").required(),
});

export const listFindingsSchema = Joi.object({ category: Joi.string().valid(...FINDING_CATEGORIES).optional() });

export const createFindingSchema = Joi.object({
  category: Joi.string()
    .valid(...FINDING_CATEGORIES)
    .required(),
  label: Joi.string().required(),
  notes: Joi.string().allow("").optional(),
  detail: Joi.string().allow("", null).max(500).optional(),
  // Whether the tag fits the category is checked in CaseFindingSvc (FINDING_TAGS_BY_CATEGORY).
  tag: Joi.string()
    .valid(...FINDING_TAGS)
    .allow(null)
    .optional(),
});

export const updateFindingSchema = Joi.object({
  label: Joi.string().optional(),
  notes: Joi.string().allow("").optional(),
  detail: Joi.string().allow("", null).max(500).optional(),
  tag: Joi.string()
    .valid(...FINDING_TAGS)
    .allow(null)
    .optional(),
  position: Joi.number().integer().min(0).allow(null).optional(),
}).min(1);

export const createWitnessSchema = Joi.object({
  name: Joi.string().required(),
  role: Joi.string().allow("").optional(),
  summary: Joi.string().allow("").optional(),
  status: Joi.string().valid("READY", "ADVERSE", "OUTSTANDING").optional(),
  credibility: Joi.number().integer().min(0).max(100).optional(),
  credibilityOverride: Joi.number().integer().min(0).max(100).allow(null).optional(),
  statementDueOn: Joi.date().iso().allow(null).optional(),
  statementReceived: Joi.boolean().optional(),
  calledBy: Joi.string().valid("OURS", "THEIRS").allow(null).optional(),
  contact: Joi.string().allow("").optional(),
  notes: Joi.string().allow("").optional(),
});

export const updateContradictionSchema = Joi.object({
  status: Joi.string().valid("OPEN", "RESOLVED", "DISMISSED").required(),
  resolutionNote: Joi.string().allow("", null).max(2000).optional(),
});

export const updateMissingEvidenceSchema = Joi.object({
  status: Joi.string().valid("OPEN", "RESOLVED", "DISMISSED").required(),
  resolutionNote: Joi.string().allow("", null).max(2000).optional(),
});

export const updateCrossExamQuestionSchema = Joi.object({
  status: Joi.string().valid("PROPOSED", "ACCEPTED", "REJECTED").optional(),
  topic: Joi.string().trim().min(1).max(80).optional(),
  question: Joi.string().trim().min(1).max(600).optional(),
  purpose: Joi.string().allow("", null).max(400).optional(),
}).min(1);

export const updateWitnessSchema = Joi.object({
  name: Joi.string().optional(),
  role: Joi.string().allow("").optional(),
  summary: Joi.string().allow("").optional(),
  status: Joi.string().valid("READY", "ADVERSE", "OUTSTANDING").optional(),
  credibility: Joi.number().integer().min(0).max(100).optional(),
  credibilityOverride: Joi.number().integer().min(0).max(100).allow(null).optional(),
  statementDueOn: Joi.date().iso().allow(null).optional(),
  statementReceived: Joi.boolean().optional(),
  // Each tick needs a proof document from this case's Documents; by/at are set server-side.
  needsDone: Joi.array()
    .items(
      Joi.object({
        key: Joi.string().max(60).required(),
        documentId: Joi.string().max(60).required(),
        note: Joi.string().max(500).allow("").optional(),
      }),
    )
    .max(30)
    .optional(),
  calledBy: Joi.string().valid("OURS", "THEIRS").allow(null).optional(),
  contact: Joi.string().allow("").optional(),
  notes: Joi.string().allow("").optional(),
}).min(1);

export const witnessFactorSchema = Joi.object({
  // null clears the lawyer's answer, which restores what the app itself found.
  answer: Joi.string().max(40).allow(null).required(),
  note: Joi.string().max(500).allow("").default(""),
});

const damageFields = {
  title: Joi.string().trim().min(1).max(200),
  description: Joi.string().allow("", null).optional(),
  // Most remedies (reinstatement, an apology) have no amount.
  amount: Joi.number().min(0).optional().allow(null),
  // Awarded by the tribunal or received by the client.
  done: Joi.boolean().optional(),
  dueDate: Joi.date().iso().optional().allow(null),
};

export const createDamageSchema = Joi.object({
  kind: Joi.string()
    .valid(...DAMAGE_KINDS)
    .required(),
  ...damageFields,
  title: damageFields.title.required(),
});

export const updateDamageSchema = Joi.object({
  kind: Joi.string()
    .valid(...DAMAGE_KINDS)
    .optional(),
  ...damageFields,
  title: damageFields.title.optional(),
}).min(1);

export const createClaimSchema = Joi.object({
  title: Joi.string().required(),
  causeOfAction: Joi.string().allow("").optional(),
  description: Joi.string().allow("").optional(),
});

export const updateClaimSchema = Joi.object({
  title: Joi.string().optional(),
  causeOfAction: Joi.string().allow("").optional(),
  description: Joi.string().allow("").optional(),
}).min(1);

export const createCitationGroundSchema = Joi.object({
  citationCheckId: Joi.string().required(),
  claimId: Joi.string().required(),
  role: Joi.string().valid("SUBSTANTIVE", "PROCEDURAL").required(),
});

export const updateReconstructionSchema = Joi.object({
  narrative: Joi.string().optional(),
  narrativeCourt: Joi.string().allow("").optional(),
  narrativeOpposing: Joi.string().allow("").optional(),
}).min(1);

export const createCaseEdgeSchema = Joi.object({
  sourceEntityId: Joi.string().required(),
  targetEntityId: Joi.string().required(),
  relationType: Joi.string()
    .valid(...CASE_EDGE_RELATION_TYPES)
    .required(),
  metadata: Joi.object().optional(),
});

export const graphViewSchema = Joi.object({
  view_type: Joi.string()
    .valid(...GRAPH_VIEW_TYPES)
    .required(),
});

export const exportBriefSchema = Joi.object({
  format: Joi.string().valid("docx", "pdf").required(),
});

export const exportBriefHistorySchema = Joi.object({
  limit: Joi.number().integer().min(1).max(100).optional(),
  cursor: Joi.string().optional(),
});

export const audioOverviewHistorySchema = exportBriefHistorySchema;

export const setAudioOverviewLanguageSchema = Joi.object({
  audioOverviewLanguage: Joi.string().valid("Korean", "English").allow(null).required(),
}).required();

export const listDecisionsSchema = Joi.object({
  status: Joi.string()
    .valid(...DECISION_STATUSES)
    .optional(),
});

export const disputeDecisionSchema = Joi.object({
  note: Joi.string().allow("").optional(),
});

export const createTheorySchema = Joi.object({
  title: Joi.string().required(),
  thesis: Joi.string().required(),
});

export const updateTheorySchema = Joi.object({
  title: Joi.string().optional(),
  thesis: Joi.string().optional(),
});

export const addTheoryClaimSchema = Joi.object({
  statement: Joi.string().required(),
  stance: Joi.string()
    .valid(...THEORY_STANCES)
    .required(),
  graphNodeId: Joi.string().optional(),
});

export const updateTheoryClaimSchema = Joi.object({
  statement: Joi.string().optional(),
  stance: Joi.string()
    .valid(...THEORY_STANCES)
    .optional(),
}).min(1);

export const addTheoryAssumptionSchema = Joi.object({
  statement: Joi.string().required(),
});

export const addTheoryOpenQuestionSchema = Joi.object({
  question: Joi.string().required(),
});

export const diffTheoriesSchema = Joi.object({
  theoryAId: Joi.string().required(),
  theoryBId: Joi.string().required(),
});

export const getTheoryDiffSchema = Joi.object({
  theoryAId: Joi.string().required(),
  theoryBId: Joi.string().required(),
});

export const listAnnotationsSchema = Joi.object({
  targetType: Joi.string()
    .valid(...ANNOTATION_TARGET_TYPES)
    .optional(),
  targetId: Joi.string().optional(),
});

export const createAnnotationSchema = Joi.object({
  targetType: Joi.string()
    .valid(...ANNOTATION_TARGET_TYPES)
    .required(),
  targetId: Joi.string().required(),
  kind: Joi.string()
    .valid(...ANNOTATION_KINDS)
    .optional(),
  body: Joi.string().required(),
});
