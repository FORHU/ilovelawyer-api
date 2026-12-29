import type { OAS3Definition, Operation, Parameter, Reference, Schema } from "swagger-jsdoc";
import {
  QUOTATION_STATUSES,
  QUOTATION_PAYMENT_STATUSES,
  EARNING_STATUSES,
  WITHDRAWAL_STATUSES,
  AI_BUDGET_STATES,
  CHARGE_KINDS,
  CHARGE_STATUSES,
  CLAIM_OUTCOMES,
  CLIENT_REQUEST_STATUSES,
  LAWYER_REGULATORS,
  LAWYER_VERIFICATION_STATUSES,
  PASS_REASONS,
  QUOTE_TYPES,
  RELEASE_REASONS,
  CLOSE_OUTCOMES,
  LAWYER_EXIT_STATUSES,
  REQUEST_URGENCIES,
  UK_JURISDICTIONS,
} from "./types/client-handoff";
import { KR_LOCAL_BARS, KR_QUALIFICATION_ROUTES, LAWYER_COUNTRIES, LAWYER_REJECTION_REASONS } from "./constants/lawyer-application.constants";
import { LAWYER_INVITE_BULK_MAX, LAWYER_INVITE_MAX_TRIAL_DAYS, LAWYER_INVITE_VIEW_STATUSES } from "./constants/lawyer-invite.constants";

/** A case's areas, by name (CaseArea). */
const caseAreaNames = (description = "The case's areas by name, one or more"): Schema => ({ type: "array", items: { type: "string" }, description, example: ["Employment"] });

/**
 * The UK client-to-lawyer hand-off API contract (ilovelawyer-api#503), merged into swagger.ts.
 * Each operation says which issue builds it. Until it lands it carries `x-implemented: false`, so
 * the frontends can mock it from /api-docs.json; when it lands, mark it `built: true`. Values and socket events: types/client-handoff.ts.
 * Data model: docs/adr/0016-client-app-shares-the-uk-api.md.
 */

type Paths = NonNullable<OAS3Definition["paths"]>;
type Schemas = NonNullable<NonNullable<OAS3Definition["components"]>["schemas"]>;
type Tags = NonNullable<OAS3Definition["tags"]>;
type S = Schema | Reference;

const CLIENT_TAG = "Lawyer Requests (client app)";
const LAWYER_TAG = "Client Requests (lawyer app)";
const BILLING_TAG = "Client Request Billing (lawyer app)";
const ADMIN_TAG = "Admin: Client Requests";
const WALLET_TAG = "Earnings and Payouts (lawyer app)";
/** Where the admin's lawyer invitations are described (LawyerInviteSvc). */
const LAWYER_INVITE_ISSUE = "docs/adr/0023-admin-lawyer-invites.md";

const ref = (name: string): Reference => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: S) => ({ "application/json": { schema } });
const ok = (description: string, schema?: S) => (schema ? { description, content: json(schema) } : { description });
const err = (description: string) => ({ description, content: json(ref("Error")) });
const page = (item: string): Schema => ({
  type: "object",
  properties: { total: { type: "integer" }, data: { type: "array", items: ref(item) } },
});
const enumOf = (values: readonly string[], description?: string): Schema => ({ type: "string", enum: [...values], ...(description ? { description } : {}) });
const money = (description?: string): S => ({ ...ref("Money"), ...(description ? { description } : {}) });
const dateTime = (description?: string, nullable = false): Schema => ({
  type: "string",
  format: "date-time",
  ...(nullable ? { nullable: true } : {}),
  ...(description ? { description } : {}),
});

const idParam = (name = "id"): Parameter => ({ name, in: "path", required: true, schema: { type: "string", format: "uuid" } });
const pageParams: Parameter[] = [
  { name: "page", in: "query", schema: { type: "integer", default: 1 } },
  { name: "limit", in: "query", schema: { type: "integer", default: 20, maximum: 100 } },
];
/** A thread is short and read whole: up to 200 a page, 100 by default (#517). */
const threadParams: Parameter[] = [
  { name: "page", in: "query", schema: { type: "integer", default: 1 } },
  { name: "limit", in: "query", schema: { type: "integer", default: 100, maximum: 200 } },
];
/** The client's thread with one lawyer (one per lawyer since phase 5b). */
const claimParam: Parameter[] = [
  { name: "claimId", in: "query", schema: { type: "string", format: "uuid" }, description: "The lawyer's thread (LawyerOffer.claimId). Left out: the hired lawyer's." },
];
const matterBinding: Parameter[] = ["caseId", "claimId"].map(name => ({
  name, in: "query", schema: { type: "string", format: "uuid" },
  description: "Supply caseId and claimId together to open the thread linked to this lawyer workspace case.",
}));
const threadPage: Schema = {
  type: "object",
  properties: {
    total: { type: "integer" },
    unread: { type: "integer", description: "The other side's messages since you last read the thread (POST .../messages/read, or your own last post)" },
    data: { type: "array", items: ref("EngagementMessage") },
  },
};

interface Op {
  tag: string;
  issue: string;
  /** The issue has landed: no "planned" marker. */
  built?: boolean;
  summary: string;
  description?: string;
  parameters?: Parameter[];
  body?: Schema;
  /** The body may be left out entirely (it is required otherwise). */
  bodyOptional?: boolean;
  responses: Record<number, object>;
}

/** One operation, planned unless `built`. Every hand-off route needs a session, so 401 is added to all. */
function op({ tag, issue, built, summary, description, parameters, body, bodyOptional, responses }: Op): Operation {
  const status = built ? `Built in ${issue}.` : `**Planned (${issue}), not implemented yet.**`;
  return {
    tags: [tag],
    summary,
    description: `${status}${description ? `\n\n${description}` : ""}`,
    "x-implemented": !!built,
    security: [{ bearerAuth: [] }],
    ...(parameters ? { parameters } : {}),
    ...(body ? { requestBody: { required: !bodyOptional, content: json(body) } } : {}),
    responses: { ...responses, 401: err("Not signed in") },
  };
}

const NOT_FOUND = err("No such request, or not one you can see");
const BAD_STATUS = err("INVALID_REQUEST_STATUS: not allowed in the request's current status (details.status)");
const LAWYER_ONLY = err("NOT_UK_TENANT or LAWYER_NOT_VERIFIED, or the account is not a lawyer");

export const clientHandoffTags: Tags = [
  {
    name: WALLET_TAG,
    description:
      "A payee's earnings from client quotations (WalletSvc): a firm's under /organizations/{id}/wallet (OWNER/ADMIN), a solo lawyer's under /users/me/wallet. Each client payment puts what the lawyer receives (the quote less the platform fee) in PENDING. It stays there while the engagement is open; when it closes, the tenant's hold (PayoutSettings.earningsHoldDays) starts, then the sweep makes it AVAILABLE. After a Lawyer Exit nothing is released until its refund is settled. Earnings made before this rule keep the date they were given at payment. Withdrawals go to the payee's bank through Stripe Connect (an Express account set up on Stripe's pages), at least the tenant's minimum.",
  },
  {
    name: CLIENT_TAG,
    description: [
      "Called by ilovelawyer-client (`USER` accounts) under `/api/client`, next to its cases: client accounts only, and no `X-Organization-Id`. Asking for a lawyer on one of the client's own UK cases, reviewing the quote, the engagement thread and feedback.",
      "",
      "Status flow: `REQUESTED → ROUTED → CLAIMED → QUOTED → CONFIRMED → ENGAGED → CLOSED`, or `EXPIRED` / `WITHDRAWN`. Declining a quote sends the request back to `ROUTED`. The client sees `ROUTED` and `CLAIMED` as one state, \"Finding a lawyer\". Either side can end an engagement.",
      "",
      "Socket events (on the existing connection, user room; refetch on receipt):",
      "",
      "| Event | Payload | When |",
      "| --- | --- | --- |",
      "| `client-request:updated` | `{ requestId, status, updatedAt }` | Any status change |",
      "| `engagement:message` | `{ requestId, claimId, message }` | A lawyer posts in their thread (from joining, phase 5b) |",
    ].join("\n"),
  },
  {
    name: LAWYER_TAG,
    description: [
      "Called by ilovelawyer-app on the UK tenant (`LAWYER` accounts). Profile settings, the Client Requests inbox, claim and pass, the conflict check, the quote, the engagement, and organization routing.",
      "",
      "A lawyer matches a request when they are verified, accepting requests, not paused, under capacity, and qualified for the case's practice area and UK jurisdiction. The first claim wins a 24h hold. A release, lapse or client decline sends the request back to the pool, and the lawyer who held it doesn't see it again.",
      "",
      "Once `ENGAGED`, the lawyer has their own Case for the engagement, seeded from the client's at that moment (`engagement.lawyerCaseId`, opened through the existing case routes, `/my-cases/{caseId}`). It's a snapshot: documents the client adds later don't reach it. AI work happens there and counts against the engagement's AI budget. \"Copy to my workspace\" (`POST /client-requests/{id}/copy`) is retired (410 `COPY_RETIRED`).",
      "",
      "Socket events (on the existing connection, user room; refetch on receipt):",
      "",
      "| Event | Payload | When |",
      "| --- | --- | --- |",
      "| `client-request:new` | `{ requestId, caseAreas, ukJurisdiction, urgency, routingExpiresAt }` | Routed to you |",
      "| `client-request:taken` | `{ requestId }` | Claimed by someone else, withdrawn or expired: drop it from the inbox |",
      "| `client-request:deleted` | `{ requestId }` | The client deleted the case: the request is gone, so drop it and tell the lawyer if they have it open |",
      "| `client-request:updated` | `{ requestId, status, updatedAt }` | A request you hold changed |",
      "| `client-request:claim-expiring` | `{ requestId, claimExpiresAt }` | 2h before your hold ends |",
      "| `engagement:message` | `{ requestId, claimId, message }` | The client posts in your thread |",
      "| `engagement:document-added` | `{ requestId, caseId, documentId, filename, submittedBy, submittedAt }` | The client adds a document to the case, or shares one in the thread |",
      "| `engagement:ai-budget` | `{ requestId, percentUsed, state }` | Crossed 80% or 100%, or topped up |",
      "| `shared-cases:changed` (existing) | `{ caseId, shared: false }` | Engagement closed: live access ended |",
    ].join("\n"),
  },
  {
    name: BILLING_TAG,
    description:
      "The organization's card on file (Stripe-hosted setup, so no card data reaches this API), the per-case fee and AI top-up history, and the Stripe webhook. The introduction fee and top-up packs are set per region in ilovelawyer-admin (ilovelawyer-api#598). Organization OWNER/ADMIN only, except the top-up packs list.",
  },
  {
    name: ADMIN_TAG,
    description:
      "ilovelawyer-admin (`ADMIN` accounts). Lawyer verification against the regulator's register, the practice areas lawyers pick from, the request queue, fees and refunds. Every action is audited.",
  },
];

export const clientHandoffSchemas: Schemas = {
  Money: {
    type: "object",
    description: "An amount in the currency's minor unit (pence).",
    properties: { amountMinor: { type: "integer" }, currency: { type: "string", enum: ["GBP"] } },
    required: ["amountMinor", "currency"],
    example: { amountMinor: 8000, currency: "GBP" },
  },
  CaseBrief: {
    type: "object",
    description: "What every matching lawyer sees before a claim. Generated from the case by AI. Never holds party names, document names or documents.",
    properties: {
      summary: { type: "string" },
      caseAreas: caseAreaNames("The case's areas by name, as when the brief was written"),
      ukJurisdiction: enumOf(UK_JURISDICTIONS),
      urgency: enumOf(REQUEST_URGENCIES, "URGENT: a hearing or deadline within 7 days; SOON: within 30"),
      knownDeadline: { type: "string", format: "date", nullable: true },
      clientNote: { type: "string", description: "The client's note on the request, as written" },
      generatedAt: dateTime(),
      intake: { ...ref("AnonymisedIntake"), nullable: true, description: "The client's intake (ADR 0018), redacted the same way summary/clientNote are. Null until the intake has run once." },
    },
    example: {
      summary: "Employee dismissed after 3 years' service without a disciplinary process; wants to know whether to bring an unfair dismissal claim.",
      caseAreas: ["Employment"],
      ukJurisdiction: "England and Wales",
      urgency: "SOON",
      knownDeadline: "2026-12-01",
      clientNote: "I'd prefer a fixed fee if possible.",
      generatedAt: "2026-10-20T09:00:00.000Z",
      intake: null,
    },
  },
  IntakeCompleteness: {
    type: "object",
    nullable: true,
    description: "Lawyer Readiness (Jev), when that check is enabled; null when it's off or hasn't run.",
    properties: {
      ready: { type: "boolean" },
      criteria: { type: "array", items: { type: "object", properties: { key: { type: "string" }, label: { type: "string" }, met: { type: "boolean" } } } },
    },
  },
  AnonymisedIntake: {
    type: "object",
    description: "The client's intake with every name, document name and source id stripped (ADR 0018) — what a lawyer sees before claiming, folded into CaseBrief.intake.",
    properties: {
      timeline: { type: "array", items: { type: "object", properties: { id: { type: "string" }, date: { type: "string", format: "date", nullable: true }, datePrecision: enumOf(["DAY", "MONTH", "YEAR", "UNKNOWN"]), text: { type: "string" } } } },
      goals: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      concerns: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      questionsForLawyer: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      deadlines: { type: "array", items: { type: "object", properties: { id: { type: "string" }, date: { type: "string", format: "date", nullable: true }, text: { type: "string" } } } },
      missing: { type: "array", items: { type: "object", properties: { id: { type: "string" }, question: { type: "string" }, why: { type: "string" } } } },
      completeness: ref("IntakeCompleteness"),
    },
  },
  CaseIntake: {
    type: "object",
    description: "The client's intake, in full (ADR 0018): real names and document names, each item carrying its source. Only through GET /client-requests/{id}/intake-package, once engaged.",
    properties: {
      generatedAt: dateTime(undefined, true),
      status: enumOf(["EMPTY", "RUNNING", "READY", "FAILED", "STALE"]),
      summary: { type: "string", nullable: true },
      people: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, role: { type: "string" } } } },
      timeline: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, date: { type: "string", format: "date", nullable: true } } } },
      facts: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      goals: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      concerns: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      questionsForLawyer: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } } },
      deadlines: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, date: { type: "string", format: "date", nullable: true } } } },
      missing: { type: "array", items: { type: "object", properties: { id: { type: "string" }, question: { type: "string" }, why: { type: "string" } } } },
      conflicts: { type: "array", items: { type: "object", properties: { id: { type: "string" }, description: { type: "string" } } } },
      storySoFar: {
        type: "array",
        description: "What the client was told we understood from their story, in their words and language. `text` may mark a detail with **bold**.",
        items: { type: "object", properties: { id: { type: "string" }, kind: enumOf(["FACT", "DEADLINE"]), text: { type: "string" } } },
      },
      completeness: ref("IntakeCompleteness"),
    },
  },
  IntakePackageForLawyer: {
    type: "object",
    description: "The engaged lawyer's full read of the client's intake (ADR 0018): the case's own fields, the client's transcript (their intake messages: the story, the questions and the chat), its documents with the client's notes, and the proof the client was asked for, alongside the live CaseIntake.",
    properties: {
      requestId: { type: "string" },
      caseId: { type: "string" },
      caseDetails: {
        type: "object",
        properties: {
          title: { type: "string" },
          caseAreas: caseAreaNames(),
          ukJurisdiction: enumOf(UK_JURISDICTIONS),
          town: { type: "string", nullable: true },
          side: { type: "string", enum: ["CLAIMANT", "RESPONDENT"], nullable: true },
          otherParties: { type: "array", items: { type: "object", properties: { name: { type: "string" }, role: { type: "string" } } } },
          clientNote: { type: "string" },
        },
      },
      intake: ref("CaseIntake"),
      transcript: { type: "array", items: { type: "object", properties: { id: { type: "string" }, role: { type: "string", enum: ["CLIENT", "AI"] }, text: { type: "string" }, createdAt: dateTime() } } },
      documents: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            status: { type: "string", enum: ["PENDING", "READY", "FAILED"] },
            category: { type: "string", nullable: true },
            url: { type: "string", nullable: true },
            note: { type: "string", nullable: true, description: "The client's note on it from the evidence step" },
            noteBy: { type: "string", enum: ["AI", "CLIENT"], nullable: true, description: "CLIENT: in their words. AI: the AI's draft, left as it was. Null with no note." },
            clientAnswer: {
              type: "object", nullable: true,
              description: "The question the AI asked the client about the file when they added it, and the answer they tapped. Null until they answered.",
              properties: { question: { type: "string" }, answer: { type: "string" } },
            },
          },
        },
      },
      evidence: {
        type: "array",
        description: "The proof the evidence step suggested to the client. Empty when the case never went through it.",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            why: { type: "string" },
            state: { type: "string", enum: ["ADDED", "OPEN", "DISMISSED"], description: "ADDED: documentId is one of documents. DISMISSED: the client said they don't have it." },
            documentId: { type: "string", nullable: true },
          },
        },
      },
      clientSummary: {
        type: "object", nullable: true,
        description: "The case summary in the client's own words, when they edited it; intake.summary stays the AI's, for comparing. Null when they never did.",
        properties: { text: { type: "string" }, editedAt: dateTime() },
      },
    },
  },
  Quote: {
    type: "object",
    properties: {
      type: enumOf(QUOTE_TYPES),
      amount: money("The lawyer's fee to the client, paid to the lawyer directly. The platform takes no cut"),
      message: { type: "string", maxLength: 2000 },
      sentAt: dateTime(),
    },
    example: { type: "FIRST_CONSULTATION", amount: { amountMinor: 15000, currency: "GBP" }, message: "Happy to review this with you on a call this week.", sentAt: "2026-10-20T12:00:00.000Z" },
  },
  LawyerPublicProfile: {
    type: "object",
    description: "What the client sees of the claiming lawyer, from QUOTED onwards.",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      avatarUrl: { type: "string", nullable: true },
      firmName: { type: "string", nullable: true, description: "Null for a solo practitioner's personal workspace" },
      regulator: enumOf(LAWYER_REGULATORS),
      registrationNumber: { type: "string", description: "SRA number, or the Law Society of Scotland / Northern Ireland number" },
      practiceAreas: { type: "array", items: { type: "string" }, description: "Names from the lawyer's site's list, which admins edit", example: ["Employment Law"] },
      qualifiedJurisdictions: { type: "array", items: enumOf(UK_JURISDICTIONS) },
      languages: { type: "array", items: { type: "string" }, example: ["English"] },
      bio: { type: "string" },
      firstConsultationFee: { ...money(), nullable: true },
      verifiedAt: dateTime(),
    },
  },
  UkRegistration: {
    type: "object",
    description: "The UK part of a Lawyer Application: what the admin checks against the regulator's register.",
    properties: {
      country: { type: "string", enum: ["UK"] },
      regulator: { ...enumOf(LAWYER_REGULATORS), nullable: true },
      registrationNumber: { type: "string", nullable: true, maxLength: 40 },
      qualifiedJurisdictions: { type: "array", items: enumOf(UK_JURISDICTIONS) },
    },
  },
  PhRegistration: {
    type: "object",
    description: "The PH part of a Lawyer Application. Only rollNumber and ibpChapter are required to submit (the PH rules aren't final).",
    properties: {
      country: { type: "string", enum: ["PH"] },
      rollNumber: { type: "string", nullable: true, maxLength: 40, description: "Roll of Attorneys number" },
      ibpChapter: { type: "string", nullable: true, maxLength: 80 },
      ibpMembershipNumber: { type: "string", nullable: true, maxLength: 40 },
      mcleNumber: { type: "string", nullable: true, maxLength: 10, pattern: "^[0-9]+$", description: "Digits only, without the period, e.g. 0012345" },
      mclePeriod: { type: "string", nullable: true, maxLength: 5, pattern: "^[IVXLCDMivxlcdm]+$", description: "As on the certificate, e.g. VII" },
      mcleComplianceNo: { type: "string", nullable: true, readOnly: true, description: "Period and number joined with a dash, e.g. VII-0012345" },
    },
  },
  KrRegistration: {
    type: "object",
    description: "The KR part of a Lawyer Application, checked against the Korean Bar Association. registrationNumber and localBar are required to submit.",
    properties: {
      country: { type: "string", enum: ["KR"] },
      registrationNumber: { type: "string", nullable: true, maxLength: 10, description: "대한변호사협회 등록번호, digits" },
      localBar: { ...enumOf(KR_LOCAL_BARS), nullable: true, description: "소속 지방변호사회" },
      qualificationRoute: { ...enumOf(KR_QUALIFICATION_ROUTES), nullable: true, description: "BAR_EXAM (변호사시험) or JRTI (사법연수원)" },
      qualificationCohort: { type: "integer", nullable: true, minimum: 1, description: "The bar exam round or JRTI class" },
      specialties: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 10, description: "Specialist areas registered with the Korean Bar Association (전문분야)" },
      registeredOn: { type: "string", format: "date", nullable: true, description: "Date of registration, YYYY-MM-DD" },
    },
  },
  ClientRequestProfile: {
    type: "object",
    description:
      "A lawyer's Lawyer Application, UK, PH or KR (the lawyer's site). On UK it also holds the settings for receiving client requests; on PH approval only shows a badge for now; on KR approval lets a new lawyer in (verify before plan).",
    properties: {
      country: enumOf(LAWYER_COUNTRIES),
      registration: { oneOf: [ref("UkRegistration"), ref("PhRegistration"), ref("KrRegistration")], discriminator: { propertyName: "country" } },
      practiceAreas: { type: "array", items: ref("LawyerPracticeArea"), description: "From the site's list (GET /practice-areas), in its order" },
      bio: { type: "string", maxLength: 1500 },
      languages: { type: "array", items: { type: "string" } },
      firstConsultationFee: {
        type: "object",
        nullable: true,
        description: "Minor units: pence on UK, centavos on PH.",
        properties: { amountMinor: { type: "integer" }, currency: { type: "string", enum: ["GBP", "PHP"] } },
      },
      acceptingRequests: { type: "boolean", description: "The lawyer's own switch (UK only). The organization can also turn it off per member" },
      enabledByOrganization: { type: "boolean", readOnly: true },
      pausedUntil: dateTime("Skipped by routing until then", true),
      capacityLimit: { type: "integer", nullable: true, minimum: 1, description: "Most engagements open at once; null for no limit" },
      openEngagements: { type: "integer", readOnly: true },
      verification: {
        type: "object",
        readOnly: true,
        properties: {
          status: enumOf(LAWYER_VERIFICATION_STATUSES),
          note: { type: "string", nullable: true, description: "The admin's note on a rejection" },
          verifiedAt: dateTime(undefined, true),
        },
      },
      missing: { type: "array", readOnly: true, items: { type: "string" }, description: "Fields still needed before verification can start" },
    },
  },
  PracticeAreaOption: {
    type: "object",
    description: "One practice area a lawyer can pick on their site.",
    properties: { id: { type: "string", format: "uuid" }, name: { type: "string", example: "Employment Law" } },
  },
  LawyerPracticeArea: {
    type: "object",
    description: "A practice area on a lawyer's application.",
    properties: {
      id: { type: "string", format: "uuid" },
      name: { type: "string", example: "Employment Law" },
      isActive: { type: "boolean", description: "False once an admin switches the area off: the lawyer keeps it until they drop it, but it no longer routes requests" },
    },
  },
  AdminCaseArea: {
    type: "object",
    description: "A kind of problem a client's case can be about (the client app's \"Type of issue\").",
    properties: {
      id: { type: "string", format: "uuid" },
      country: enumOf(LAWYER_COUNTRIES),
      code: { type: "string", example: "EMPLOYMENT", description: "What cases and practice areas hold. Fixed once made" },
      name: { type: "string", maxLength: 60 },
      description: { type: "string", maxLength: 500, description: "What Jev is told the area covers when it decides a case's areas" },
      isActive: { type: "boolean", description: "Off: hidden from the client's picker and from Jev, kept on cases that have it. OTHER is always on" },
      sortOrder: { type: "integer" },
      caseCount: { type: "integer", description: "Cases that have it" },
      practiceAreaCount: { type: "integer", description: "Practice areas that map to it. Deleting needs both counts at 0" },
      createdAt: dateTime(),
      updatedAt: dateTime(),
    },
  },
  AdminPracticeArea: {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      country: enumOf(LAWYER_COUNTRIES),
      name: { type: "string", maxLength: 100 },
      caseArea: { type: "string", nullable: true, example: "EMPLOYMENT", description: "The code of one of the site's client case areas (GET /admin/case-areas) a lawyer with this area is routed; null never routes. Matching is UK only for now" },
      isActive: { type: "boolean", description: "Off: hidden from the picker and from matching, kept where held" },
      sortOrder: { type: "integer" },
      lawyerCount: { type: "integer", description: "Lawyers holding it. Deleting needs 0" },
      createdAt: dateTime(),
      updatedAt: dateTime(),
    },
  },
  ClaimSummary: {
    type: "object",
    properties: {
      byMe: { type: "boolean" },
      lawyer: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, description: "Only for the holder and the organization's OWNER/ADMIN" },
      claimedAt: dateTime(),
      claimExpiresAt: dateTime("24h after joining: the time to quote. A quoted claim waits for the client"),
      outcome: { ...enumOf(CLAIM_OUTCOMES), nullable: true, description: "Null while it's open. NOT_CHOSEN: the client hired another lawyer, or didn't pick in time" },
    },
  },
  ChargeSummary: {
    type: "object",
    properties: { id: { type: "string" }, status: enumOf(CHARGE_STATUSES), amount: money(), failureReason: { type: "string", nullable: true } },
  },
  QuoteTerms: {
    type: "object",
    description: "How the platform fee deducted from a quote is worked out now: platformFeeBps of the quoted amount, never below minPlatformFee nor above the amount; none on a free quote",
    properties: { platformFeeBps: { type: "integer", example: 1500 }, minPlatformFee: money() },
  },
  Quotation: {
    type: "object",
    description: "The lawyer's quotation. total is the amount the lawyer quoted, what the client pays; platformFee is deducted from it and serviceFee (total - platformFee) is what the lawyer receives. The fee is fixed when it's sent; acceptedAmount when the client accepts.",
    properties: {
      id: { type: "string" },
      claimId: { type: "string" },
      type: enumOf(QUOTE_TYPES),
      status: enumOf(QUOTATION_STATUSES),
      serviceFee: money(),
      platformFeeBps: { type: "integer" },
      platformFee: money(),
      total: money(),
      acceptedAmount: { ...money(), nullable: true },
      message: { type: "string" },
      expiresAt: dateTime("Set by the lawyer: the client accepts and pays before it"),
      sentAt: dateTime(undefined, true),
      acceptedAt: dateTime(undefined, true),
      paidAt: dateTime(undefined, true),
    },
  },
  QuotationInvoice: {
    type: "object",
    description: "The client's payment for the lawyer's quotation, as the engaged lawyer's invoice. refunded is what the client got back so far; lawyerRefunded the part that came out of the service fee.",
    properties: {
      number: { type: "string", example: "INV-20261103-0DFFFFA6" },
      status: enumOf(["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED"]),
      issuedAt: dateTime("When the client paid"),
      payee: { type: "object", properties: { name: { type: "string", description: "The firm, else the solo lawyer" }, lawyerName: { type: "string" } } },
      client: { type: "object", properties: { name: { type: "string" } } },
      caseName: { type: "string" },
      quoteType: enumOf(QUOTE_TYPES),
      description: { type: "string", description: "The quotation's message" },
      serviceFee: money(),
      platformFee: money(),
      total: money(),
      refunded: money(),
      lawyerRefunded: money(),
      payment: { type: "object", properties: { provider: { type: "string", example: "STRIPE" }, reference: { type: "string", description: "Stripe's PaymentIntent id, or ours for a dummy payment" } } },
    },
  },
  QuotationPayment: {
    type: "object",
    properties: {
      id: { type: "string" },
      quotationId: { type: "string" },
      status: enumOf(QUOTATION_PAYMENT_STATUSES),
      amount: money(),
      serviceFee: money(),
      platformFee: money(),
      refunded: money(),
      provider: { type: "string", enum: ["STRIPE", "DUMMY"] },
      failureReason: { type: "string", nullable: true },
      succeededAt: dateTime(undefined, true),
      createdAt: dateTime(),
    },
  },
  Wallet: {
    type: "object",
    properties: {
      id: { type: "string" },
      owner: { type: "object", properties: { type: { type: "string", enum: ["ORGANIZATION", "USER"] }, id: { type: "string" } } },
      currency: { type: "string" },
      balances: { type: "object", properties: { pending: money(), available: money("Can be below zero after a refund of money already withdrawn"), reserved: money("On its way to the bank"), withdrawn: money() } },
      payoutAccount: {
        type: "object",
        properties: {
          available: { type: "boolean", description: "False while the wallet's currency has no payout route (KRW): setting up payouts and withdrawing answer 409 PAYOUTS_NOT_AVAILABLE" },
          provider: { type: "string", nullable: true, enum: ["STRIPE", "DUMMY"] }, connected: { type: "boolean" }, detailsSubmitted: { type: "boolean" }, payoutsEnabled: { type: "boolean" } },
      },
      minWithdrawal: money(),
      earningsHoldDays: { type: "integer", nullable: true },
    },
  },
  Earning: {
    type: "object",
    properties: {
      id: { type: "string" },
      requestId: { type: "string" },
      quotationId: { type: "string" },
      status: enumOf(EARNING_STATUSES),
      gross: money("What the client paid"),
      platformFee: money(),
      net: money("What the lawyer receives: gross less the platform fee"),
      reversed: money("Taken back by refunds or a lost dispute"),
      disputed: { type: "boolean" },
      availableAt: dateTime("When it can be withdrawn: the tenant's hold after the engagement closed. Null while the engagement is open, or while a Lawyer Exit on it is unsettled", true),
      releasedAt: dateTime(undefined, true),
      createdAt: dateTime(),
    },
  },
  Withdrawal: {
    type: "object",
    properties: { id: { type: "string" }, status: enumOf(WITHDRAWAL_STATUSES), amount: money(), failureReason: { type: "string", nullable: true }, paidAt: dateTime(undefined, true), createdAt: dateTime() },
  },
  LawyerExitForLawyer: {
    type: "object",
    description: "The lawyer's own Lawyer Exit on this engagement: what they said and where the refund stands",
    properties: {
      status: enumOf(LAWYER_EXIT_STATUSES),
      reason: enumOf(RELEASE_REASONS),
      workDone: { type: "boolean" },
      claimed: { ...money("What they claimed for the work done"), nullable: true },
      refunded: money("What the client has been given back for it"),
      createdAt: dateTime(),
      settledAt: dateTime(undefined, true),
    },
  },
  EngagementCompletion: {
    type: "object",
    description:
      "The lawyer's \"the work is finished\", which the client confirms. While it waits on the client, requestedAt is set and it closes by itself at autoClosesAt. declinedAt/declineReason: the client's last \"it isn't finished yet\", until the lawyer asks again. confirmedBy: how it closed, once it has",
    properties: {
      requestedAt: dateTime("Set while it waits on the client", true),
      note: { type: "string", nullable: true, description: "The lawyer's note to the client" },
      autoClosesAt: dateTime("While it waits: when the engagement closes by itself", true),
      declinedAt: dateTime(undefined, true),
      declineReason: { type: "string", nullable: true, description: "What the client said is left" },
      confirmedBy: { type: "string", enum: ["CLIENT", "AUTO"], nullable: true },
    },
  },
  ClientRefundSummary: {
    type: "object",
    description: "What the client paid the lawyer they hired, and the refunds on it. lawyerExit is set when the lawyer stopped acting: where the refund stands, never why",
    properties: {
      paid: money(),
      refunded: money("Given back so far"),
      pending: money("Sent to the bank, not back yet"),
      refunds: { type: "array", items: { type: "object", properties: { id: { type: "string" }, amount: money(), status: { type: "string", enum: ["PENDING", "SUCCEEDED", "FAILED"] }, createdAt: dateTime() } } },
      lawyerExit: { type: "object", nullable: true, properties: { status: enumOf(LAWYER_EXIT_STATUSES), createdAt: dateTime(), settledAt: dateTime(undefined, true) } },
    },
  },
  LawyerExitForAdmin: {
    type: "object",
    properties: {
      id: { type: "string" },
      requestId: { type: "string" },
      caseId: { type: "string" },
      caseName: { type: "string", nullable: true },
      status: enumOf(LAWYER_EXIT_STATUSES),
      lawyer: { type: "object", properties: { id: { type: "string" }, name: { type: "string", nullable: true }, firmName: { type: "string", nullable: true } } },
      client: { type: "object", properties: { id: { type: "string" }, name: { type: "string", nullable: true } } },
      reason: enumOf(RELEASE_REASONS),
      note: { type: "string", nullable: true, description: "May name the other party: admins only, never in the activity feed or the audit log" },
      workDone: { type: "boolean" },
      claimed: { ...money("What the lawyer claims for the work done"), nullable: true },
      claimNote: { type: "string", nullable: true },
      refunded: money("What this exit gave back"),
      failureReason: { type: "string", nullable: true, description: "Why its refund failed (NEEDS_ATTENTION)" },
      decision: { type: "object", nullable: true, properties: { decidedById: { type: "string" }, decidedAt: dateTime(), note: { type: "string", nullable: true } } },
      payment: {
        type: "object",
        nullable: true,
        description: "Null when nothing was paid through ilovelawyer",
        properties: { id: { type: "string" }, status: enumOf(QUOTATION_PAYMENT_STATUSES), amount: money(), serviceFee: money(), platformFee: money(), refunded: money(), refundable: money(), refundableServiceFee: money() },
      },
      createdAt: dateTime(),
      settledAt: dateTime(undefined, true),
    },
  },
  ClientRequestForLawyer: {
    type: "object",
    properties: {
      id: { type: "string" },
      status: enumOf(CLIENT_REQUEST_STATUSES),
      brief: ref("CaseBrief"),
      routedAt: dateTime(undefined, true),
      routingExpiresAt: dateTime("48h after routing: until then, lawyers can join while a place is free", true),
      lawyersOn: { type: "integer", description: "Several lawyers (phase 5): how many are on it now" },
      maxLawyers: { type: "integer", description: "How many can be on it at once: 3, or 1 while it's only for the lawyer the client named" },
      askedForYou: { type: "boolean", description: "The client asked for this lawyer by name, from the marketplace" },
      onlyForYou: { type: "boolean", description: "Only this lawyer is offered it until routingExpiresAt; after that, or once they pass, it goes to every matching lawyer" },
      claim: { ...ref("ClaimSummary"), nullable: true },
      quote: { ...ref("Quote"), nullable: true },
      quotation: { ...ref("Quotation"), nullable: true, description: "The lawyer's draft or sent quotation" },
      quoteTerms: ref("QuoteTerms"),
      perCaseFee: { ...money("The region's old introduction fee: only charged on requests confirmed before quotation payments"), readOnly: true },
      paysLawyerDirectly: { type: "boolean", readOnly: true, description: "The client pays this lawyer directly (KR): no quotation payment, earning or platform fee through ilovelawyer" },
      charge: { ...ref("ChargeSummary"), nullable: true, description: "The per-case fee, on requests confirmed before quotation payments" },
      engagement: {
        type: "object",
        nullable: true,
        properties: {
          caseId: { type: "string", description: "The client's case the request is on. The lawyer can't open it (no access is granted since seeding); open lawyerCaseId" },
          lawyerCaseId: { type: "string", nullable: true, description: "The lawyer's own Case for this engagement, seeded from the client's when they were engaged: the one to open. A snapshot as of then. Null only if seeding failed, or on an engagement from before seeding" },
          workspaceId: { type: "string", description: "The client's workspace the case lives in. Only meaningful on a legacy engagement that still has read-only access to the client's case" },
          clientName: { type: "string" },
          engagedAt: dateTime(),
          closedAt: dateTime(undefined, true),
          closedBy: { type: "string", enum: ["LAWYER", "CLIENT"], nullable: true },
          copyCaseId: { type: "string", nullable: true, description: "Legacy: a workspace copy made through the retired copy endpoint, on an engagement from before seeding" },
          completion: { ...ref("EngagementCompletion"), nullable: true, description: "Your \"the work is finished\": null until you've said it" },
          paid: { type: "boolean", description: "GET /client-requests/{id} and close only: the client paid through ilovelawyer, so closing needs an outcome" },
          exit: { ...ref("LawyerExitForLawyer"), nullable: true, description: "GET /client-requests/{id} and close only: the lawyer's own Lawyer Exit, if they made one" },
        },
      },
      assignedTo: { type: "object", nullable: true, properties: { id: { type: "string" }, name: { type: "string" } } },
    },
  },
  LawyerRequestForClient: {
    type: "object",
    properties: {
      id: { type: "string" },
      caseId: { type: "string" },
      status: enumOf(CLIENT_REQUEST_STATUSES),
      note: { type: "string" },
      consentVersion: { type: "string" },
      consentAcceptedAt: dateTime(),
      createdAt: dateTime(),
      lawyers: {
        type: "array",
        description: "Several lawyers (phase 5): everyone on the request now, oldest first, and the one engaged. claimId is what confirm and decline take",
        items: {
          type: "object",
          properties: {
            claimId: { type: "string" },
            joinedAt: dateTime(),
            lawyer: ref("LawyerPublicProfile"),
            quote: { ...ref("Quote"), nullable: true, description: "Null until they've quoted" },
            quotation: { ...ref("Quotation"), nullable: true, description: "With the platform fee, the total and the expiry; null until they've quoted" },
          },
        },
      },
      pickByAt: dateTime("While ROUTED with a quote in: the request expires if the client hasn't picked one by then (7 days after the first quote)", true),
      openToLawyers: { type: "boolean", description: "More lawyers can still take it up: ROUTED, inside its 48h, and fewer than 3 lawyers on it (1 while requestedOnly)" },
      requestedLawyer: {
        type: "object",
        nullable: true,
        properties: { id: { type: "string" }, name: { type: "string" } },
        description: "The lawyer the client asked for by name, from the marketplace. Kept once it has gone to other lawyers",
      },
      requestedOnly: { type: "boolean", description: "Only requestedLawyer is offered it, until routingExpiresAt. Then, or once they pass, give it back or let their hold lapse, it goes to every matching lawyer for 48h" },
      routingExpiresAt: { type: "string", format: "date-time", nullable: true, description: "While ROUTED: when lawyers can no longer take it up (the named lawyer's 24h while requestedOnly)" },
      lawyer: { ...ref("LawyerPublicProfile"), nullable: true, description: "The lawyer hired, or until then the only quote; null with several. firmName is null for a solo practitioner's personal workspace" },
      quote: { ...ref("Quote"), nullable: true, description: "That lawyer's quote" },
      quotation: { ...ref("Quotation"), nullable: true, description: "That lawyer's quotation" },
      awaitingPayment: { type: "boolean", description: "The client accepted a quotation and hasn't paid it yet (CONFIRMED). Never true when paysLawyerDirectly" },
      paysLawyerDirectly: { type: "boolean", description: "On this site the client pays the hired lawyer directly (KR): accepting a quote engages the lawyer at once, and POST .../payment answers 409 LAWYER_FEES_DIRECT" },
      referralDisclosure: { type: "string", nullable: true, description: "Shown on the quote screen; the client acknowledges it to confirm" },
      sharingNotice: { type: "string", nullable: true, description: "What hiring a lawyer hands over (the case, documents and AI chat, and the lawyer's copy). Shown with the quotes and on the payment screen; the same words as the consent text" },
      engagedAt: dateTime(undefined, true),
      closedAt: dateTime(undefined, true),
      closedBy: { type: "string", enum: ["LAWYER", "CLIENT"], nullable: true },
      feedback: { ...ref("EngagementFeedback"), nullable: true },
      completion: { ...ref("EngagementCompletion"), nullable: true, description: "The lawyer says the work is finished: confirm it or say what's left. Null until they've said it" },
      refund: { ...ref("ClientRefundSummary"), nullable: true, description: "Null until the client paid the lawyer they hired through ilovelawyer" },
    },
  },
  ConflictParties: {
    type: "object",
    description: "The case's parties, for the claiming lawyer's conflict check. Every read is audited.",
    properties: {
      parties: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string" }, role: { type: "string", example: "Opposing party" } } },
      },
    },
  },
  LawyerRequestConsent: {
    type: "object",
    description: "The current consent wording. The client accepts this version when creating a request. Wording pending solicitor review (FORHU/ilovelawyer-app#846).",
    properties: {
      version: { type: "string", example: "2026-10-20" },
      consentText: { type: "string", description: "Sharing the anonymised brief; party names to the claiming lawyer; read access on confirm; the lawyer may keep a copy" },
      referralDisclosure: { type: "string", description: "The lawyer pays the platform for the introduction (SRA)" },
    },
  },
  LawyerRequestEligibility: {
    type: "object",
    properties: {
      eligible: { type: "boolean" },
      reason: {
        type: "string",
        nullable: true,
        enum: ["NOT_UK_CASE", "REGION_UNKNOWN", "PERSONAL_INJURY_EXCLUDED", "REQUEST_ALREADY_OPEN", null],
        description: "NOT_UK_CASE (the client said it's outside the UK) shows \"Not available yet\". REGION_UNKNOWN: ask which part of the UK",
      },
      openRequestId: { type: "string", nullable: true, description: "Set with REQUEST_ALREADY_OPEN" },
    },
  },
  DocumentComment: {
    type: "object",
    description: "B6: a lawyer's comment on one of the client's documents, or the client's answer to one (replyTo). The socket event document:comment carries {caseId, requestId, comment} to the other side.",
    properties: {
      id: { type: "string", format: "uuid" },
      documentId: { type: "string", format: "uuid" },
      side: { type: "string", enum: ["LAWYER", "CLIENT"] },
      author: { type: "string", description: "The lawyer's name on their comments; empty on the client's" },
      body: { type: "string" },
      replyTo: { type: "string", format: "uuid", nullable: true },
      createdAt: { type: "string", format: "date-time" },
      canReply: { type: "boolean", description: "On a lawyer's comment: the client can still answer it. False on a reply" },
    },
  },
  EngagementMessage: {
    type: "object",
    description: "Encrypted at rest like other messages.",
    properties: {
      id: { type: "string" },
      requestId: { type: "string" },
      claimId: { type: "string", nullable: true, description: "The lawyer's claim the thread belongs to" },
      author: {
        type: "object",
        description: "Before the lawyer is hired, the client's messages show as \"Client\", with no id.",
        properties: { id: { type: "string", nullable: true }, name: { type: "string" }, side: { type: "string", enum: ["CLIENT", "LAWYER", "SYSTEM"] } },
      },
      body: { type: "string" },
      document: {
        type: "object",
        nullable: true,
        properties: {
          id: { type: "string" },
          filename: { type: "string" },
          submittedBy: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
          submittedAt: dateTime(),
        },
      },
      createdAt: dateTime(),
    },
  },
  EngagementFeedback: {
    type: "object",
    properties: { rating: { type: "integer", minimum: 1, maximum: 5 }, comment: { type: "string", maxLength: 2000 }, createdAt: dateTime() },
  },
  AiBudget: {
    type: "object",
    description: "The engagement's own AI budget, separate from any allowance in the lawyer's plan. Counts AI use on the lawyer's workspace copy.",
    properties: {
      included: money("Comes with the per-case fee"),
      toppedUp: money(),
      used: money(),
      remaining: money(),
      percentUsed: { type: "number" },
      state: enumOf(AI_BUDGET_STATES, "WARNING from 80%; EXHAUSTED at 100%, when AI actions answer 403 ENGAGEMENT_AI_BUDGET_SPENT"),
    },
  },
  TopUpPack: {
    type: "object",
    properties: { id: { type: "string" }, name: { type: "string" }, price: money(), credit: money("AI credit added to the engagement") },
    example: { id: "standard", name: "Standard", price: { amountMinor: 4000, currency: "GBP" }, credit: { amountMinor: 2400, currency: "GBP" } },
  },
  PaymentCard: {
    type: "object",
    properties: {
      brand: { type: "string", example: "visa" },
      last4: { type: "string", example: "4242" },
      expMonth: { type: "integer" },
      expYear: { type: "integer" },
      provider: { type: "string", enum: ["STRIPE", "DUMMY"], description: "DUMMY: a test card (LAWYER_PAYMENT_PROVIDER=dummy), never charged for real" },
      updatedAt: dateTime(),
    },
  },
  Charge: {
    type: "object",
    properties: {
      id: { type: "string" },
      kind: enumOf(CHARGE_KINDS),
      status: enumOf(CHARGE_STATUSES),
      amount: money(),
      credit: { ...money("AI_TOP_UP only: the AI credit it adds to the engagement's budget"), nullable: true },
      refunded: money(),
      requestId: { type: "string" },
      lawyer: { type: "object", nullable: true, properties: { id: { type: "string" }, name: { type: "string" } } },
      failureReason: { type: "string", nullable: true },
      receiptUrl: { type: "string", nullable: true, description: "Stripe's receipt for a paid charge; null for a DUMMY test card or before it's paid" },
      provider: { type: "string", enum: ["STRIPE", "DUMMY"], nullable: true, description: "The card's provider; null before the first attempt" },
      createdAt: dateTime(),
    },
  },
  OrganizationMemberRequestSetting: {
    type: "object",
    properties: {
      userId: { type: "string" },
      name: { type: "string" },
      role: { type: "string", enum: ["OWNER", "ADMIN", "MANAGER", "MEMBER"] },
      enabled: { type: "boolean", description: "The organization's switch for this member" },
      acceptingRequests: { type: "boolean", description: "The member's own switch" },
      verificationStatus: enumOf(LAWYER_VERIFICATION_STATUSES),
      openEngagements: { type: "integer" },
    },
  },
  RegisterCheck: {
    type: "object",
    description: "The regulator's register entry for the lawyer's registration number, compared with their profile.",
    properties: {
      register: enumOf(LAWYER_REGULATORS),
      checkedAt: dateTime(),
      found: { type: "boolean" },
      registeredName: { type: "string", nullable: true },
      practising: { type: "boolean", nullable: true },
      admittedOn: { type: "string", format: "date", nullable: true },
      mismatches: { type: "array", items: { type: "string", enum: ["NOT_FOUND", "NAME", "NOT_PRACTISING", "JURISDICTION"] } },
    },
  },
  AdminLawyerVerification: {
    type: "object",
    properties: {
      userId: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
      organizationName: { type: "string", nullable: true, description: "Null for a solo practitioner" },
      firm: {
        type: "object",
        nullable: true,
        description: "The lawyer's organization's details; null for a solo practitioner. Not reviewed separately",
        properties: {
          name: { type: "string" },
          regulator: { ...enumOf(LAWYER_REGULATORS), nullable: true },
          registrationNumber: { type: "string", nullable: true },
          phone: { type: "string", nullable: true },
          address: {
            type: "object",
            properties: { line1: { type: "string", nullable: true }, line2: { type: "string", nullable: true }, city: { type: "string", nullable: true }, postcode: { type: "string", nullable: true } },
          },
        },
      },
      profile: ref("ClientRequestProfile"),
      registerCheck: { ...ref("RegisterCheck"), nullable: true, description: "Null when the register couldn't be reached; the admin checks by hand" },
      submittedAt: dateTime("When the profile last joined the queue; null while UNSUBMITTED", true),
      invitedBy: {
        type: "object",
        nullable: true,
        description: "Set when a platform admin invited this lawyer: the invite verified their first application, with no review in this queue",
        properties: {
          name: { type: "string", nullable: true, description: "The inviting admin; null once their account is gone" },
          invitedAt: dateTime(),
        },
      },
    },
  },
  AdminLawyerInvite: {
    type: "object",
    description: "A platform admin's invitation to a lawyer. Never carries the token, which only the email has.",
    properties: {
      id: { type: "string" },
      email: { type: "string" },
      site: enumOf(LAWYER_COUNTRIES),
      trialDays: { type: "integer", minimum: 1, maximum: LAWYER_INVITE_MAX_TRIAL_DAYS },
      status: enumOf(LAWYER_INVITE_VIEW_STATUSES, "EXPIRED: still PENDING but past expiresAt"),
      expiresAt: dateTime(),
      lastSentAt: dateTime(),
      createdAt: dateTime(),
      revokedAt: dateTime(undefined, true),
      note: { type: "string", nullable: true, description: "For other admins only" },
      invitedBy: { type: "object", nullable: true, properties: { id: { type: "string" }, name: { type: "string" } } },
      lawyer: {
        type: "object",
        nullable: true,
        description: "Once accepted: how far the lawyer has got",
        properties: {
          userId: { type: "string" },
          name: { type: "string", nullable: true },
          signedUpAt: dateTime("When the account claimed the invite (its email was verified)", true),
          applicationSubmittedAt: dateTime(undefined, true),
          verificationStatus: { ...enumOf(LAWYER_VERIFICATION_STATUSES), nullable: true },
          trialEndsAt: dateTime("Set when the application is in", true),
        },
      },
      emailSent: { type: "boolean", description: "Create and resend only: whether the email went. If not, resend it" },
    },
  },
  LawyerInviteLookup: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["valid", "expired", "revoked", "accepted"] },
      email: { type: "string", description: "The address the invite is for: the sign-up page locks its email field to it" },
      site: enumOf(LAWYER_COUNTRIES),
      siteName: { type: "string" },
      trialDays: { type: "integer" },
    },
  },
  AdminClientRequest: {
    type: "object",
    properties: {
      id: { type: "string" },
      status: enumOf(CLIENT_REQUEST_STATUSES),
      createdAt: dateTime(),
      ageHours: { type: "number" },
      unclaimedOver48h: { type: "boolean" },
      caseAreas: caseAreaNames(),
      ukJurisdiction: enumOf(UK_JURISDICTIONS),
      matchedLawyers: { type: "integer" },
      claims: {
        type: "array",
        items: { type: "object", properties: { lawyerId: { type: "string" }, lawyerName: { type: "string" }, claimedAt: dateTime(), outcome: { ...enumOf(CLAIM_OUTCOMES), nullable: true } } },
      },
      organizationName: { type: "string", nullable: true },
      charges: { type: "array", items: ref("Charge") },
    },
  },
  FeesSummaryRow: {
    type: "object",
    properties: {
      id: { type: "string", description: "Lawyer or organization id, per groupBy" },
      name: { type: "string" },
      engagements: { type: "integer" },
      perCaseFees: money(),
      topUps: money(),
      refunds: money(),
    },
  },
};

const requestId = [idParam()];

export const clientHandoffPaths: Paths = {
  // ── Client app ──────────────────────────────────────────────────────────
  "/client/lawyer-requests/consent": {
    get: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#507", built: true,
      summary: "The current consent and referral-fee disclosure text",
      description: "direct=true: the text for asking one lawyer by name first (POST with lawyerId), which has its own version.",
      parameters: [{ name: "direct", in: "query", schema: { type: "boolean", default: false } }],
      responses: { 200: ok("Consent text", ref("LawyerRequestConsent")) },
    }),
  },
  "/client/lawyer-requests/eligibility": {
    get: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#507", built: true,
      summary: "Whether to show Get a lawyer on a case, and why not",
      parameters: [{ name: "caseId", in: "query", required: true, schema: { type: "string", format: "uuid" } }],
      responses: { 200: ok("Eligibility", ref("LawyerRequestEligibility")), 404: err("No such case of yours") },
    }),
  },
  "/client/lawyer-requests": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#507", built: true,
      summary: "Ask for a lawyer on one of your UK cases",
      description: "Stores the consent with its version and time, generates the anonymised brief (#508) and routes it (#509).",
      body: {
        type: "object",
        required: ["caseId", "consentVersion", "consentAccepted"],
        properties: {
          caseId: { type: "string", format: "uuid" },
          note: { type: "string", maxLength: 1000 },
          consentVersion: { type: "string", description: "The version from GET /lawyer-requests/consent the client agreed to" },
          consentAccepted: { type: "boolean", enum: [true] },
          lawyerId: {
            type: "string",
            format: "uuid",
            description: "Ask this lawyer by name (GET /client/lawyers), with the direct consent version. Only they are offered it for 24h; then, or once they pass, it goes to every matching lawyer",
          },
        },
      },
      responses: {
        201: ok("Request created (REQUESTED)", ref("LawyerRequestForClient")),
        400: err("CONSENT_REQUIRED, or a validation error"),
        404: err("No such case of yours, or LAWYER_NOT_FOUND"),
        409: err("REQUEST_ALREADY_OPEN or CONSENT_VERSION_STALE"),
        422: err("NOT_UK_CASE, REGION_UNKNOWN, PERSONAL_INJURY_EXCLUDED, LAWYER_NOT_AVAILABLE or LAWYER_NOT_A_MATCH"),
      },
    }),
    get: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#507", built: true,
      summary: "Your lawyer requests, newest first",
      parameters: [{ name: "caseId", in: "query", schema: { type: "string", format: "uuid" } }, ...pageParams],
      responses: { 200: ok("Requests", page("LawyerRequestForClient")) },
    }),
  },
  "/client/lawyer-requests/{id}": {
    get: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#507", built: true,
      summary: "One request: status, and from QUOTED the lawyer's profile and quote",
      parameters: requestId,
      responses: { 200: ok("Request", ref("LawyerRequestForClient")), 404: NOT_FOUND },
    }),
  },
  "/client/lawyer-requests/{id}/withdraw": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#507", built: true,
      summary: "Withdraw before engagement",
      description: "Allowed up to QUOTED. Any claim ends WITHDRAWN and matching lawyers get client-request:taken.",
      parameters: requestId,
      responses: { 200: ok("Withdrawn", ref("LawyerRequestForClient")), 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client/lawyer-requests/{id}/confirm": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#513", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Confirm one lawyer's quote",
      description:
        "Accepts one lawyer's quotation, while it's open and before its expiry (409 QUOTATION_EXPIRED), once. Several lawyers (phase 5): claimId (or quotationId) names it (400 QUOTE_REQUIRED when there are several and none is named); the other lawyers on the request end NOT_CHOSEN and are notified. Moves to CONFIRMED with the quotation ACCEPTED and its total fixed (acceptedAmount); the client then pays it (POST .../quotations/{quotationId}/payment), and paying engages the request. A quotation with nothing to pay (a free first consultation) engages it at once. Nothing is charged to the lawyer.",
      parameters: requestId,
      body: {
        type: "object",
        required: ["disclosureAcknowledged"],
        properties: { disclosureAcknowledged: { type: "boolean", enum: [true] }, claimId: { type: "string", description: "Whose quote; optional when there's only one" } },
      },
      responses: { 200: ok("Confirmed or engaged", ref("LawyerRequestForClient")), 400: err("DISCLOSURE_NOT_ACKNOWLEDGED or QUOTE_REQUIRED"), 404: NOT_FOUND, 409: err("INVALID_REQUEST_STATUS or QUOTATION_EXPIRED") },
    }),
  },
  "/client/lawyer-requests/{id}/quotations/{quotationId}/accept": {
    post: op({
      tag: CLIENT_TAG,
      issue: "quotation payments", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Accept a lawyer's quotation",
      description: "POST .../confirm by the quotation's id.",
      parameters: [...requestId, idParam("quotationId")],
      body: { type: "object", required: ["disclosureAcknowledged"], properties: { disclosureAcknowledged: { type: "boolean", enum: [true] } } },
      responses: { 200: ok("Confirmed, or engaged when there's nothing to pay", ref("LawyerRequestForClient")), 400: err("DISCLOSURE_NOT_ACKNOWLEDGED"), 404: NOT_FOUND, 409: err("INVALID_REQUEST_STATUS or QUOTATION_EXPIRED") },
    }),
  },
  "/client/lawyer-requests/{id}/quotations/{quotationId}/reject": {
    post: op({
      tag: CLIENT_TAG,
      issue: "quotation payments", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Reject a lawyer's quotation",
      description: "POST .../decline by the quotation's id. The quotation is REJECTED with the reason.",
      parameters: [...requestId, idParam("quotationId")],
      body: { type: "object", properties: { reason: { type: "string", maxLength: 500 } } },
      responses: { 200: ok("Rejected", ref("LawyerRequestForClient")), 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client/lawyer-requests/{id}/quotations/{quotationId}/payment": {
    post: op({
      tag: CLIENT_TAG,
      issue: "quotation payments", built: true,
      summary: "Pay the accepted quotation",
      description:
        "Starts (or resumes) paying the accepted amount, before the quotation's expiry (409 QUOTATION_EXPIRED). With Stripe: a PENDING payment and a PaymentIntent on ilovelawyer's account, whose client secret the app hands to Stripe's Payment Element; the same intent comes back while it's open. It settles on payment_intent.succeeded or GET .../payment. With the dummy provider: it settles now (402 PAYMENT_DECLINED for testOutcome decline). Paid: ENGAGED, the lawyer gets read-only access, and the amount less the platform fee goes to their wallet.",
      parameters: [...requestId, idParam("quotationId")],
      body: { type: "object", properties: { testOutcome: { type: "string", enum: ["decline"], description: "Dummy provider only" } } },
      responses: {
        200: ok("Started, or paid", {
          type: "object",
          properties: {
            payment: ref("QuotationPayment"),
            intent: { type: "object", nullable: true, properties: { clientSecret: { type: "string" }, publishableKey: { type: "string" } } },
          },
        }),
        402: err("PAYMENT_DECLINED"),
        404: NOT_FOUND,
        409: err("INVALID_REQUEST_STATUS or QUOTATION_EXPIRED"),
      },
    }),
  },
  "/client/lawyer-requests/{id}/payment": {
    get: op({
      tag: CLIENT_TAG,
      issue: "quotation payments", built: true,
      summary: "Where the client's payment stands",
      description: "The newest attempt on the request's accepted quotation, checked with Stripe first while PENDING (so the app learns the outcome without waiting for the webhook). Null before any attempt.",
      parameters: requestId,
      responses: { 200: ok("The payment", { type: "object", properties: { payment: { ...ref("QuotationPayment"), nullable: true } } }), 404: NOT_FOUND },
    }),
  },
  "/client/lawyer-requests/{id}/decline": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#513", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Decline one lawyer's quote",
      description:
        "While that quote is open. Nothing is charged. The claim ends DECLINED (the reason stays on it), the lawyer is notified and doesn't see the request again, and their place frees up; the other lawyers carry on. claimId names the quote (400 QUOTE_REQUIRED when there are several and none is named). With nobody left on it, the request is routed again for 48h.",
      parameters: requestId,
      body: { type: "object", properties: { reason: { type: "string", maxLength: 500 }, claimId: { type: "string" } } },
      responses: { 200: ok("Declined", ref("LawyerRequestForClient")), 400: err("QUOTE_REQUIRED"), 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client/lawyer-requests/{id}/messages": {
    get: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#517", built: true,
      summary: "Your thread with one lawyer, oldest first",
      description:
        "One thread per lawyer (phase 5b): it opens when they join, and stays readable once their claim ends or the engagement closes. Without claimId, the hired lawyer's thread (409 before anyone is hired); 404 for a claimId that isn't on this request.",
      parameters: [...requestId, ...claimParam, ...threadParams],
      responses: { 200: ok("Messages", threadPage), 404: NOT_FOUND, 409: BAD_STATUS },
    }),
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#517", built: true,
      summary: "Post in your thread with one lawyer, optionally sharing a document from the case",
      description:
        "While the lawyer is on the request: text only. Once they're hired: text, a document already on the case (documentId), or both; sharing a document also sends engagement:document-added to the lawyer. The lawyer gets engagement:message. Encrypted at rest. Posting marks the thread read for you.",
      parameters: [...requestId, ...claimParam],
      body: { type: "object", properties: { body: { type: "string", maxLength: 5000 }, documentId: { type: "string", format: "uuid" } } },
      responses: {
        201: ok("Posted", ref("EngagementMessage")),
        400: err("Neither text nor a document, or DOCUMENTS_AFTER_HIRE (a document before hiring this lawyer)"),
        404: err("Not your request, the claim isn't on it, or the document isn't on the case"),
        409: err("ENGAGEMENT_CLOSED (read-only after close), THREAD_CLOSED (the lawyer's claim ended) or INVALID_REQUEST_STATUS"),
      },
    }),
  },
  "/client/lawyer-requests/{id}/messages/read": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#517", built: true,
      summary: "Mark your thread with one lawyer read",
      description: "That lawyer's messages up to now stop counting as unread. claimId as for GET.",
      parameters: [...requestId, ...claimParam],
      responses: { 204: { description: "Marked read" }, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client/lawyer-requests/{id}/end": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#519",
      summary: "End the engagement (the client's side of close)",
      description:
        "Allowed while ENGAGED. Same effect as the lawyer closing it: CLOSED with closedBy CLIENT, the lawyer's read-only access is removed at once, and the thread becomes read-only. The lawyer keeps any workspace copy they made (UK file-retention rules). The lawyer is notified. Nothing is refunded, and the lawyer's earning starts its hold.",
      parameters: requestId,
      body: { type: "object", properties: { reason: { type: "string", maxLength: 1000, description: "Shown to the lawyer" } } },
      responses: { 200: ok("Ended", ref("LawyerRequestForClient")), 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client/lawyer-requests/{id}/completion/confirm": {
    post: op({
      tag: CLIENT_TAG,
      issue: "engagement completion",
      summary: "Confirm the work is finished (closes the engagement)",
      description:
        "Allowed while ENGAGED and the lawyer has said the work is finished (completion.requestedAt). CLOSED with closedBy LAWYER and completion.confirmedBy CLIENT: the lawyer's read-only access is removed and the thread becomes read-only. The lawyer is notified. Nothing is refunded, and the lawyer's earning starts its hold. Unanswered, it closes by itself at completion.autoClosesAt.",
      parameters: requestId,
      responses: { 200: ok("Closed", ref("LawyerRequestForClient")), 404: NOT_FOUND, 409: err("COMPLETION_NOT_REQUESTED, or INVALID_REQUEST_STATUS") },
    }),
  },
  "/client/lawyer-requests/{id}/completion/decline": {
    post: op({
      tag: CLIENT_TAG,
      issue: "engagement completion",
      summary: "Say the work isn't finished yet",
      description:
        "Allowed while the lawyer's \"the work is finished\" waits on the client. The engagement stays ENGAGED and the lawyer carries on; they're told, with the reason, and can say it's finished again later.",
      parameters: requestId,
      body: { type: "object", required: ["reason"], properties: { reason: { type: "string", minLength: 1, maxLength: 1000, description: "What's left, shown to the lawyer" } } },
      responses: { 200: ok("Still engaged", ref("LawyerRequestForClient")), 400: err("No reason"), 404: NOT_FOUND, 409: err("COMPLETION_NOT_REQUESTED, or INVALID_REQUEST_STATUS") },
    }),
  },
  "/client/lawyer-requests/{id}/feedback": {
    post: op({
      tag: CLIENT_TAG,
      issue: "ilovelawyer-api#519",
      summary: "Rate the lawyer after the engagement closes",
      description: "Once per request. Allowed only when CLOSED.",
      parameters: requestId,
      body: { type: "object", required: ["rating"], properties: { rating: { type: "integer", minimum: 1, maximum: 5 }, comment: { type: "string", maxLength: 2000 } } },
      responses: { 201: ok("Stored", ref("EngagementFeedback")), 404: NOT_FOUND, 409: err("Already given, or INVALID_REQUEST_STATUS") },
    }),
  },

  // ── Lawyer app: profile ─────────────────────────────────────────────────
  "/practice-areas": {
    get: op({
      tag: LAWYER_TAG,
      issue: "practice areas",
      built: true,
      summary: "The practice areas a lawyer can pick on a site",
      description: "Switched-on areas only, in the order admins set. Pass the application's country (ClientRequestProfile.country).",
      parameters: [{ name: "country", in: "query", required: true, schema: enumOf(LAWYER_COUNTRIES) }],
      responses: { 200: ok("Areas", { type: "array", items: ref("PracticeAreaOption") }), 400: err("No country") },
    }),
  },
  "/users/me/client-request-profile": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#504", built: true,
      summary: "Your Lawyer Application",
      responses: { 200: ok("Profile", ref("ClientRequestProfile")), 403: err("NOT_A_LAWYER or NOT_SUPPORTED_TENANT") },
    }),
    patch: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#504", built: true,
      summary: "Update your Lawyer Application",
      description:
        "registration must be your own site's (400 WRONG_COUNTRY otherwise). Changing what was checked sends a VERIFIED or REJECTED application back to PENDING: UK regulator, number or jurisdictions; PH Roll number or IBP chapter. Turning on acceptingRequests answers 403 NOT_UK_TENANT on PH, and before verification 422 PROFILE_INCOMPLETE or 403 LAWYER_NOT_VERIFIED.",
      body: {
        type: "object",
        properties: {
          registration: { oneOf: [ref("UkRegistration"), ref("PhRegistration"), ref("KrRegistration")], discriminator: { propertyName: "country" } },
          practiceAreaIds: {
            type: "array",
            items: { type: "string" },
            description:
              "Replaces your areas. Ids from GET /practice-areas for your site (400 UNKNOWN_PRACTICE_AREA otherwise). An area an admin switched off can be kept but not added (400 PRACTICE_AREA_INACTIVE). Changing areas never sends the application back for verification",
          },
          bio: { type: "string", maxLength: 1500 },
          languages: { type: "array", items: { type: "string" } },
          firstConsultationFee: {
            type: "object",
            nullable: true,
            properties: { amountMinor: { type: "integer" }, currency: { type: "string", enum: ["GBP", "PHP"], description: "Your site's" } },
          },
          acceptingRequests: { type: "boolean" },
          pausedUntil: dateTime(undefined, true),
          capacityLimit: { type: "integer", minimum: 1, nullable: true },
        },
      },
      responses: { 200: ok("Updated", ref("ClientRequestProfile")), 400: err("Validation error"), 403: LAWYER_ONLY, 422: err("PROFILE_INCOMPLETE (details.missing)") },
    }),
  },

  // ── Lawyer app: inbox, claim, quote, engagement ─────────────────────────
  "/client-requests": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#511", built: true,
      summary: "The Client Requests inbox",
      description: "inbox: routed to you, unclaimed, not passed. mine: ones you hold or are engaged on. history: ones you held that ended (released, lapsed, declined, closed).",
      parameters: [{ name: "view", in: "query", schema: { type: "string", enum: ["inbox", "mine", "history"], default: "inbox" } }, ...pageParams],
      responses: { 200: ok("Requests", page("ClientRequestForLawyer")), 403: LAWYER_ONLY },
    }),
  },
  "/client-requests/{id}": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#511", built: true,
      summary: "One request: the brief, and your claim, quote and engagement",
      parameters: requestId,
      responses: { 200: ok("Request", ref("ClientRequestForLawyer")), 403: LAWYER_ONLY, 404: NOT_FOUND },
    }),
  },
  "/client-requests/{id}/claim": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#511", built: true,
      summary: "Accept: join the request, with 24h to quote",
      description:
        "Several lawyers (phase 5): up to 3 at once, each seeing the names for the conflict check and quoting. Joining again returns the request. Once the third joins, the other matching lawyers get client-request:taken. Needs no card: sending the quote does (FORHU/ilovelawyer-app#933). Nothing is charged until the client confirms.",
      parameters: requestId,
      responses: {
        200: ok("Joined (CLAIMED to this lawyer)", ref("ClientRequestForLawyer")),
        403: LAWYER_ONLY,
        404: NOT_FOUND,
        409: err("REQUEST_FULL or INVALID_REQUEST_STATUS"),
      },
    }),
  },
  "/client-requests/{id}/approve": {
    post: op({
      tag: LAWYER_TAG,
      issue: "quotation removal (R-2)", built: true,
      summary: "Approve the case: the lawyer the client chose engages it",
      description:
        "Only the lawyer the client sent the request to, after accepting it (CLAIMED) and inside the 24h hold. Needs `noConflict: true`, the lawyer's tick that they checked for a conflict; it is recorded in the audit log (client_request.approved) and nowhere else. The request and the claim become ENGAGED in one step, the lawyer is given their own seeded Case, and the client is told (bell and email). No quote, payment or earning. 409 DIRECT_ONLY when the client didn't choose this lawyer, HAS_OPEN_QUOTE while a quote from before is still live, CLAIM_EXPIRED after the hold.",
      parameters: requestId,
      body: { type: "object", required: ["noConflict"], properties: { noConflict: { type: "boolean", enum: [true] } } },
      responses: {
        200: ok("Engaged (ENGAGED)", ref("ClientRequestForLawyer")),
        400: err("Validation error: noConflict missing or not true"),
        403: LAWYER_ONLY,
        404: NOT_FOUND,
        409: err("DIRECT_ONLY, HAS_OPEN_QUOTE, CLAIM_EXPIRED or INVALID_REQUEST_STATUS"),
      },
    }),
  },
  "/client-requests/{id}/pass": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#511", built: true,
      summary: "Pass: hide the request from you",
      description:
        "The body is optional. A reason and note, when given, are kept for ilovelawyer staff only and are never shown to the client; a pass with neither stores nothing.",
      parameters: requestId,
      body: { type: "object", properties: { reason: enumOf(PASS_REASONS), note: { type: "string", maxLength: 500 } } },
      bodyOptional: true,
      responses: { 204: ok("Hidden"), 400: err("Unknown reason, or a note over 500 characters"), 403: LAWYER_ONLY, 404: NOT_FOUND },
    }),
  },
  "/client-requests/{id}/parties": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#512", built: true,
      summary: "Party names for the conflict check",
      description:
        "The client (role \"Client\") first, then the case's other parties as the client entered them. Only for the lawyer holding the claim, while CLAIMED (inside the 24h hold) or QUOTED; 404 for anyone who never held it. Every read is audited (client_request.parties_viewed).",
      parameters: requestId,
      responses: { 200: ok("Parties", ref("ConflictParties")), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("CLAIM_EXPIRED or INVALID_REQUEST_STATUS") },
    }),
  },
  "/client-requests/{id}/intake-package": {
    get: op({
      tag: LAWYER_TAG,
      issue: "docs/adr/0018-client-app-is-intake-not-advice.md", built: true,
      summary: "The client's full intake: the case, the transcript, the documents and the live CaseIntake",
      description:
        "Only once ENGAGED, and only for the lawyer that engagement is for (404 otherwise, same as copy/close). Read-only; no redaction — the lawyer already has full case access through the engagement grant. Every read is audited (client_request.intake_package_viewed).",
      parameters: requestId,
      responses: { 200: ok("Intake package", ref("IntakePackageForLawyer")), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("INVALID_REQUEST_STATUS: this request isn't engaged") },
    }),
  },
  "/client-requests/{id}/document-comments": {
    get: op({
      tag: LAWYER_TAG,
      issue: "B6", built: true,
      summary: "The lawyer's comments on the client's documents, with the client's replies, oldest first",
      description: "Only the engaged lawyer, while ENGAGED, as the intake package. Only this lawyer's thread. 409 DOCUMENT_COMMENTS_UNAVAILABLE on KR, whose approved hand-off shows frozen copies.",
      parameters: requestId,
      responses: { 200: ok("Comments", { type: "array", items: ref("DocumentComment") }), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("INVALID_REQUEST_STATUS or DOCUMENT_COMMENTS_UNAVAILABLE") },
    }),
  },
  "/client-requests/{id}/documents/{documentId}/comments": {
    post: op({
      tag: LAWYER_TAG,
      issue: "B6", built: true,
      summary: "Comment on one of the client's documents (an id from the intake package)",
      description: "The client sees it under the document in the app's Feed and can answer it while the engagement lasts.",
      parameters: [...requestId, idParam("documentId")],
      body: { type: "object", required: ["body"], properties: { body: { type: "string", minLength: 1, maxLength: 2000 } } },
      responses: { 201: ok("Comment", ref("DocumentComment")), 400: err("Empty or too long"), 403: LAWYER_ONLY, 404: err("No such request, or the document isn't on its case"), 409: err("INVALID_REQUEST_STATUS or DOCUMENT_COMMENTS_UNAVAILABLE") },
    }),
  },
  "/client-requests/{id}/release": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#512", built: true,
      summary: "Give the request back (conflict found, no capacity, out of scope)",
      description:
        "From CLAIMED, or QUOTED before the client answers. The claim ends RELEASED and the request is routed again for 48h without you, and announced again (#510). Audited (client_request.released) with the reason; the note stays on the claim only, since it may name the conflict.",
      parameters: requestId,
      body: { type: "object", required: ["reason"], properties: { reason: enumOf(RELEASE_REASONS), note: { type: "string", maxLength: 500 } } },
      responses: { 200: ok("Back to ROUTED", ref("ClientRequestForLawyer")), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client-requests/{id}/quote": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#512", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Send your quote to the client (draft and send in one)",
      description:
        "Allowed while CLAIMED and inside the 24h hold (409 CLAIM_EXPIRED after it). Moves to QUOTED, once. GBP only. `amount` is what the client pays; the tenant's platform fee (QuoteTerms) is deducted from it and the lawyer receives the rest, fixed when the quote is sent. `expiresAt` is the lawyer's: the client accepts and pays before it (at most 90 days away). A FIXED_FEE needs an amount above 0; a FIRST_CONSULTATION may be free (no platform fee, nothing to pay). Nothing is charged to the lawyer, so no card on file is needed.",
      parameters: requestId,
      body: {
        type: "object",
        required: ["type", "amount", "message", "expiresAt"],
        properties: { type: enumOf(QUOTE_TYPES), amount: money(), message: { type: "string", maxLength: 2000 }, expiresAt: dateTime() },
      },
      responses: { 200: ok("Quoted (QUOTED)", ref("ClientRequestForLawyer")), 400: err("Validation error, or QUOTATION_EXPIRY_INVALID"), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("CLAIM_EXPIRED or INVALID_REQUEST_STATUS") },
    }),
  },
  "/client-requests/{id}/quotation": {
    put: op({
      tag: LAWYER_TAG,
      issue: "quotation payments", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Save your quotation as a draft",
      description: "Same body as POST .../quote. Priced with the tenant's platform fee as it is now, so the app can show what the lawyer receives. Only the lawyer sees a draft. Inside the 24h hold, until sent (409 once sent).",
      parameters: requestId,
      body: {
        type: "object",
        required: ["type", "amount", "message", "expiresAt"],
        properties: { type: enumOf(QUOTE_TYPES), amount: money(), message: { type: "string", maxLength: 2000 }, expiresAt: dateTime() },
      },
      responses: { 200: ok("Draft saved", ref("ClientRequestForLawyer")), 400: err("Validation error, or QUOTATION_EXPIRY_INVALID"), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("CLAIM_EXPIRED or INVALID_REQUEST_STATUS") },
    }),
  },
  "/client-requests/{id}/quotation/send": {
    post: op({
      tag: LAWYER_TAG,
      issue: "quotation payments", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Send the draft quotation to the client",
      description: "DRAFT -> SENT, once, priced again with the tenant's terms now and fixed from here on. Inside the 24h hold and before the quotation's own expiry (409 QUOTATION_EXPIRED). The request's pick-by date moves out to this expiry if it's later.",
      parameters: requestId,
      responses: { 200: ok("Quoted (QUOTED)", ref("ClientRequestForLawyer")), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("CLAIM_EXPIRED, QUOTATION_EXPIRED or INVALID_REQUEST_STATUS") },
    }),
  },
  "/client-requests/{id}/quotation/withdraw": {
    post: op({
      tag: LAWYER_TAG,
      issue: "quotation payments", built: true,
      summary: "Removed, always 409 QUOTATIONS_REMOVED: Withdraw your sent quotation",
      description: "Before the client accepts it. The quotation is WITHDRAWN and the lawyer's claim ends RELEASED, as giving the request back does (audited as client_request.released).",
      parameters: requestId,
      responses: { 200: ok("Withdrawn", ref("ClientRequestForLawyer")), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client-requests/{id}/charge/retry": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#513", built: true,
      summary: "Retry the per-case fee after updating the card",
      description:
        "Only the lawyer holding the request, while CONFIRMED with a FAILED charge (409 otherwise, including while a payment is still processing). Each retry is a new payment on the current card; two at once can't both run. An attempt that got no answer from Stripe is retried with the same idempotency key, so it can't charge twice. If it still hasn't gone through 48h after the client confirmed, the request goes back to other lawyers (the claim ends LAPSED) and the lawyer is told (#933).",
      parameters: requestId,
      responses: { 200: ok("Engaged, or still failed", ref("ClientRequestForLawyer")), 402: err("CHARGE_FAILED"), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client-requests/{id}/copy": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#514",
      summary: "Retired: copy the client's case to your workspace",
      description:
        "Retired. Every engagement now seeds the lawyer their own Case when it's engaged (engagement.lawyerCaseId on the request), so there's nothing to copy. Always 410 COPY_RETIRED, for every request; nothing is queued or recorded. Copies made before retirement are untouched (engagement.copyCaseId).",
      parameters: requestId,
      responses: {
        410: err("COPY_RETIRED"),
      },
    }),
  },
  "/client-requests/{id}/invoice": {
    get: op({
      tag: LAWYER_TAG,
      issue: "quotation payments", built: true,
      summary: "The client's payment for your quote, as an invoice",
      description: "Only the lawyer engaged on the request, while ENGAGED or after it closed. invoice is null when nothing was paid through ilovelawyer (a free first consultation, or a request accepted before quotation payments).",
      parameters: requestId,
      responses: { 200: ok("The invoice", { type: "object", properties: { invoice: { ...ref("QuotationInvoice"), nullable: true } } }), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client-requests/{id}/ai-budget": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#515",
      summary: "The engagement's AI budget meter",
      parameters: requestId,
      responses: { 200: ok("Budget", ref("AiBudget")), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },
  "/client-requests/{id}/ai-top-ups": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#516", built: true,
      summary: "Buy a top-up pack, after the lawyer approves it",
      description:
        "Never automatic: refused (400) without approved: true. Charged at once to the same card as the per-case fee (the firm's, or a solo lawyer's own). The credit is added once Stripe confirms the payment, from its direct answer or the webhook, then engagement:ai-budget is sent. A charge still PENDING (the bank is deciding) adds nothing yet. The charge, with its credit, shows in the fee history; a declined one shows as FAILED and adds nothing.",
      parameters: requestId,
      body: { type: "object", required: ["packId", "approved"], properties: { packId: { type: "string" }, approved: { type: "boolean", enum: [true] } } },
      responses: {
        202: ok("Charged (SUCCEEDED), or PENDING while the bank decides", ref("Charge")),
        400: err("Not approved, or no pack with that id"),
        402: err("CARD_REQUIRED: no card on file (nothing is charged or recorded). CHARGE_FAILED: declined"),
        403: LAWYER_ONLY,
        404: NOT_FOUND,
        409: err("INVALID_REQUEST_STATUS: not engaged, or another top-up is still being charged (chargeStatus PENDING)"),
      },
    }),
  },
  "/client-requests/{id}/messages": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#517", built: true,
      summary: "Your thread with the client, oldest first",
      description:
        "Open from joining (phase 5b), for your latest claim on the request (404 if you never joined it). Still readable once your claim ends or the engagement closes. Until you're hired, the client's messages show as \"Client\".",
      parameters: [...requestId, ...threadParams, ...matterBinding],
      responses: { 200: ok("Messages", threadPage), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: BAD_STATUS },
    }),
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#517", built: true,
      summary: "Post in the thread",
      description:
        "While you're on the request, or engaged. The lawyer can't add documents to the client's case (read-only), so no documentId here. The client gets engagement:message. Encrypted at rest. Posting marks the thread read for you.",
      parameters: [...requestId, ...matterBinding],
      body: { type: "object", required: ["body"], properties: { body: { type: "string", maxLength: 5000 } } },
      responses: { 201: ok("Posted", ref("EngagementMessage")), 400: err("No text"), 403: LAWYER_ONLY, 404: NOT_FOUND, 409: err("ENGAGEMENT_CLOSED or THREAD_CLOSED (your claim ended)") },
    }),
  },
  "/client-requests/{id}/messages/read": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#517", built: true,
      summary: "Mark the thread read",
      description: "The client's messages up to now stop counting as unread (the Messages button's count).",
      parameters: [...requestId, ...matterBinding],
      responses: { 204: { description: "Marked read" }, 403: LAWYER_ONLY, 404: NOT_FOUND },
    }),
  },
  "/client-requests/{id}/close": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#519",
      summary: "Close the engagement",
      description:
        "Closing moves it to CLOSED (closedBy LAWYER), removes the read-only grant (shared-cases:changed) and makes the thread read-only. Your workspace copy stays. The client is told by bell and email. The client can also end it from their side (POST /client/lawyer-requests/{id}/end).\n\n" +
        "A paid engagement (engagement.paid) needs an `outcome` (400 CLOSE_OUTCOME_REQUIRED); an unpaid one without one is WORK_FINISHED. WORK_FINISHED doesn't close it yet: the client is asked to confirm the work is finished (engagement.completion), with `note` as your note to them. It stays ENGAGED, and you keep your access, until they confirm (it closes; nothing is refunded and your earning's hold starts then) or say what's left (you carry on and can ask again); unanswered, it closes by itself at completion.autoClosesAt. 409 COMPLETION_PENDING while it already waits on them. CANT_CONTINUE closes it at once: is a Lawyer Exit (#972): give the `reason` and whether any work was done. Nothing is refunded automatically: an admin reads your reason and decides the client's refund (everything, the platform fee included, when you did no work or the reason isn't good enough; or part of your share for work you did). Work done: give what you claim for it (`claimed`, at most your share of the fee: 400 CLAIM_EXCEEDS_FEE) and why (`claimNote`). A disputed payment isn't refunded: the bank decides first. Nothing of the earning is released until the exit is settled. The client isn't offered you again on this case. A Lawyer Exit's notes stay with ilovelawyer: never shown to the client, nor in the case's activity feed or the audit log.",
      parameters: requestId,
      body: {
        type: "object",
        properties: {
          outcome: enumOf(CLOSE_OUTCOMES),
          note: { type: "string", maxLength: 1000, description: "WORK_FINISHED: your note to the client, with the ask to confirm. CANT_CONTINUE: for ilovelawyer only" },
          reason: { ...enumOf(RELEASE_REASONS), description: "CANT_CONTINUE only, required" },
          workDone: { type: "boolean", description: "CANT_CONTINUE only, required" },
          claimed: { ...money("With workDone: what you claim for the work, at most your share"), description: "Required with workDone" },
          claimNote: { type: "string", maxLength: 500, description: "Required with workDone: what you did" },
        },
      },
      responses: {
        200: ok("Closed, or (WORK_FINISHED) still ENGAGED and waiting on the client", ref("ClientRequestForLawyer")),
        400: err("CLOSE_OUTCOME_REQUIRED, CLAIM_EXCEEDS_FEE"),
        403: LAWYER_ONLY,
        404: NOT_FOUND,
        409: err("COMPLETION_PENDING, or INVALID_REQUEST_STATUS"),
      },
    }),
  },
  "/client-requests/{id}/reassign": {
    post: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#518",
      summary: "Organization OWNER/ADMIN: give a claimed or engaged request to another member",
      description: "The member must be eligible (verified, enabled, qualified, under capacity). On an engaged request the read-only grant moves to them. Audited.",
      parameters: requestId,
      body: { type: "object", required: ["userId"], properties: { userId: { type: "string", format: "uuid" } } },
      responses: { 200: ok("Reassigned", ref("ClientRequestForLawyer")), 400: err("REASSIGN_TARGET_NOT_ELIGIBLE"), 403: err("Not the organization's OWNER/ADMIN"), 404: NOT_FOUND, 409: BAD_STATUS },
    }),
  },

  // ── Lawyer app: organization ────────────────────────────────────────────
  "/organizations/{id}/client-requests": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#518",
      summary: "OWNER/ADMIN: the organization's claimed and engaged requests, with their charges",
      description: "Request details and charges only. The client's case opens only for the assigned lawyer.",
      parameters: [idParam(), { name: "status", in: "query", schema: enumOf(CLIENT_REQUEST_STATUSES) }, ...pageParams],
      responses: { 200: ok("Requests", page("ClientRequestForLawyer")), 403: err("Not the organization's OWNER/ADMIN") },
    }),
  },
  "/organizations/{id}/client-requests/members": {
    get: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#518",
      summary: "OWNER/ADMIN: each member's client request switch",
      parameters: [idParam()],
      responses: { 200: ok("Members", { type: "array", items: ref("OrganizationMemberRequestSetting") }), 403: err("Not the organization's OWNER/ADMIN") },
    }),
  },
  "/organizations/{id}/members/{userId}/client-requests": {
    patch: op({
      tag: LAWYER_TAG,
      issue: "ilovelawyer-api#518",
      summary: "OWNER/ADMIN: turn client requests on or off for a member",
      description: "Off stops new routing to them. It doesn't take away requests they already hold.",
      parameters: [idParam(), idParam("userId")],
      body: { type: "object", required: ["enabled"], properties: { enabled: { type: "boolean" } } },
      responses: { 200: ok("Updated", ref("OrganizationMemberRequestSetting")), 403: err("Not the organization's OWNER/ADMIN"), 404: err("Not a member") },
    }),
  },

  // ── Lawyer app: billing ─────────────────────────────────────────────────
  "/organizations/{id}/billing/card": {
    get: op({
      tag: BILLING_TAG,
      issue: "ilovelawyer-api#505",
      summary: "The organization's card on file",
      description:
        "Pass setupSessionId (from returnUrl after Stripe) to have that setup applied first if it completed, so the card shows without waiting for the webhook. OWNER/ADMIN only, for reading too.",
      parameters: [idParam(), { name: "setupSessionId", in: "query", schema: { type: "string" }, description: "The session returnUrl came back with" }],
      responses: { 200: ok("The card, or null", { ...ref("PaymentCard"), nullable: true }), 403: err("Not the organization's OWNER/ADMIN") },
    }),
  },
  "/organizations/{id}/billing/card/setup-session": {
    post: op({
      tag: BILLING_TAG,
      issue: "ilovelawyer-api#505",
      summary: "Start a Stripe-hosted card setup (add or replace the card)",
      description:
        "Returns a Stripe Checkout URL in setup mode: the card is typed into Stripe's page, never sent here. Stripe sends the user back to returnUrl with ?cardSetup=done&setupSessionId=cs_... (or ?cardSetup=cancelled); the app then calls GET .../billing/card?setupSessionId=... The webhook (checkout.session.completed) saves it too, once either way. The organization's Stripe customer is made on its first setup. With LAWYER_PAYMENT_PROVIDER=dummy a test card (visa 4242) is saved at once and the url is returnUrl?cardSetup=done. Audited as org.payment_card_updated.",
      parameters: [idParam()],
      body: { type: "object", required: ["returnUrl"], properties: { returnUrl: { type: "string", description: "Must be on an allowed app origin" } } },
      responses: {
        200: ok("Setup session", { type: "object", properties: { url: { type: "string" } } }),
        400: err("RETURN_URL_NOT_ALLOWED: not on one of the app's origins (CLIENT_URL)"),
        403: err("Not the organization's OWNER/ADMIN"),
        502: err("PAYMENT_PROVIDER_ERROR: Stripe couldn't start the setup"),
      },
    }),
  },
  "/organizations/{id}/billing/fees": {
    get: op({
      tag: BILLING_TAG,
      issue: "ilovelawyer-api#513", built: true,
      summary: "Fee history: per-case fees, AI top-ups and refunds",
      parameters: [idParam(), { name: "kind", in: "query", schema: enumOf(CHARGE_KINDS) }, ...pageParams],
      responses: { 200: ok("Charges", page("Charge")), 403: err("Not the organization's OWNER/ADMIN") },
    }),
  },
  "/users/me/billing/card": {
    get: op({
      tag: BILLING_TAG,
      issue: "docs/adr/0022", built: true,
      summary: "A solo lawyer's own card on file",
      description:
        "A solo lawyer has no organization, so the per-case fee is charged to their own card. Same shape and setupSessionId handling as GET /organizations/{id}/billing/card.",
      parameters: [{ name: "setupSessionId", in: "query", schema: { type: "string" }, description: "The session returnUrl came back with" }],
      responses: { 200: ok("The card, or null", { ...ref("PaymentCard"), nullable: true }) },
    }),
  },
  "/users/me/billing/card/setup-session": {
    post: op({
      tag: BILLING_TAG,
      issue: "docs/adr/0022", built: true,
      summary: "Start a Stripe-hosted setup of a solo lawyer's own card",
      description:
        "As POST /organizations/{id}/billing/card/setup-session, for the lawyer's own card (their own Stripe customer). Audited as account.payment_card_updated.",
      body: { type: "object", required: ["returnUrl"], properties: { returnUrl: { type: "string", description: "Must be on an allowed app origin" } } },
      responses: {
        200: ok("Setup session", { type: "object", properties: { url: { type: "string" } } }),
        400: err("RETURN_URL_NOT_ALLOWED: not on one of the app's origins (CLIENT_URL)"),
        502: err("PAYMENT_PROVIDER_ERROR: Stripe couldn't start the setup"),
      },
    }),
  },
  "/users/me/billing/fees": {
    get: op({
      tag: BILLING_TAG,
      issue: "docs/adr/0022", built: true,
      summary: "A solo lawyer's own fee history",
      description: "Charges for client requests the lawyer took in their own workspace (no organization).",
      parameters: [{ name: "kind", in: "query", schema: enumOf(CHARGE_KINDS) }, ...pageParams],
      responses: { 200: ok("Charges", page("Charge")) },
    }),
  },
  "/billing/top-up-packs": {
    get: op({
      tag: BILLING_TAG,
      issue: "ilovelawyer-api#516", built: true,
      summary: "The AI top-up packs on offer",
      description: "The active packs of the caller's region, set in ilovelawyer-admin (Settings, Lawyer fees; ilovelawyer-api#598).",
      responses: { 200: ok("Packs", { type: "array", items: ref("TopUpPack") }) },
    }),
  },
  "/webhooks/stripe": {
    post: {
      ...op({
        tag: BILLING_TAG,
        issue: "ilovelawyer-api#537",
        built: true,
        summary: "Stripe webhook (Stripe only, not the apps)",
        description:
          "POST /api/webhooks/stripe. Mounted with a raw body ahead of express.json(), so the signature can be checked. Idempotent per Stripe event id (StripeWebhookEvent). Built for the client app's payments: checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed and checkout.session.expired. A law firm's card (ilovelawyer-api#505) is saved from checkout.session.completed in setup mode. The per-case fee (#513) settles from payment_intent.succeeded and payment_intent.payment_failed (metadata.purpose organization_charge), read fresh from Stripe.",
        responses: {},
      }),
      // Stripe signs the request instead of sending a session, so no 401.
      responses: { 200: ok("Processed, or already seen"), 400: err("Bad signature") },
      security: [],
    },
  },

  // ── Admin ───────────────────────────────────────────────────────────────
  "/admin/lawyer-verifications": {
    get: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#506",
      summary: "Lawyer Applications for one site, with the register check, newest submission first",
      parameters: [
        { name: "site", in: "query", schema: { ...enumOf(LAWYER_COUNTRIES), default: "UK" } },
        { name: "status", in: "query", schema: { ...enumOf(LAWYER_VERIFICATION_STATUSES), default: "PENDING" } },
        ...pageParams,
      ],
      responses: { 200: ok("Verifications", page("AdminLawyerVerification")), 403: err("Not an admin") },
    }),
  },
  "/admin/lawyer-verifications/{userId}/verify": {
    post: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#506",
      summary: "Approve a Lawyer Application",
      description:
        "UK: the admin confirms which jurisdictions the lawyer is qualified in (required, 400 without); they replace the lawyer's own. PH: no jurisdictions, only the optional note. The note is internal: it goes in the audit log, not to the lawyer. 409 unless PENDING. Audited.",
      parameters: [idParam("userId")],
      body: {
        type: "object",
        properties: {
          confirmedJurisdictions: { type: "array", items: enumOf(UK_JURISDICTIONS), minItems: 1, description: "UK only" },
          note: { type: "string", maxLength: 1000 },
        },
      },
      responses: { 200: ok("Verified", ref("AdminLawyerVerification")), 400: err("Invalid body"), 403: err("Not an admin"), 404: err("No such lawyer"), 409: err("Not PENDING") },
    }),
  },
  "/admin/lawyer-verifications/{userId}/reject": {
    post: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#506",
      summary: "Reject a Lawyer Application, with a note they will see",
      description:
        "UK reasons: NAME_MISMATCH, NOT_PRACTISING, WRONG_JURISDICTION, OTHER. PH reasons: NAME_MISMATCH, ROLL_NOT_FOUND, NOT_IN_GOOD_STANDING, OTHER. A reason from the other country answers 400. They drop out of routing. Requests they hold are released. Audited.",
      parameters: [idParam("userId")],
      body: {
        type: "object",
        required: ["reason"],
        properties: {
          reason: { type: "string", enum: LAWYER_REJECTION_REASONS, description: "Each but OTHER sends the lawyer a canned sentence, in the application's country's wording" },
          note: { type: "string", maxLength: 1000, description: "Required for OTHER, where it is the whole message; otherwise appended to the canned sentence" },
        },
      },
      responses: { 200: ok("Rejected", ref("AdminLawyerVerification")), 400: err("Invalid body"), 403: err("Not an admin"), 404: err("No such lawyer"), 409: err("Not PENDING") },
    }),
  },
  "/admin/lawyer-invites": {
    get: op({
      tag: ADMIN_TAG,
      issue: LAWYER_INVITE_ISSUE,
      built: true,
      summary: "One site's lawyer invitations, newest first, with how far each invited lawyer has got",
      parameters: [
        { name: "site", in: "query", schema: { ...enumOf(LAWYER_COUNTRIES), default: "UK" } },
        { name: "status", in: "query", schema: enumOf(LAWYER_INVITE_VIEW_STATUSES, "Every status when left out") },
        ...pageParams,
      ],
      responses: { 200: ok("Invitations", page("AdminLawyerInvite")), 403: err("Not an admin") },
    }),
    post: op({
      tag: ADMIN_TAG,
      issue: LAWYER_INVITE_ISSUE,
      built: true,
      summary: "Invite a lawyer: solo, first application verified on submission, and a free trial",
      description:
        "Emails a sign-up link on the site's lawyer app, valid 14 days. The account that verifies this email on that site claims it: approved, solo, and held until its Lawyer Application is in, which is then verified with no admin review and starts the free trial (trialDays, default 30). A newer invite to the same address on the same site replaces this one. 409 EMAIL_HAS_ACCOUNT when the address already has an account; 409 EMAIL_HAS_FIRM_INVITE when a firm has invited it. Under /admin/tenants/{code}, site comes from the path. Audited.",
      body: {
        type: "object",
        required: ["email"],
        properties: {
          email: { type: "string", format: "email" },
          site: { ...enumOf(LAWYER_COUNTRIES), description: "Required outside the tenant namespace" },
          trialDays: { type: "integer", minimum: 1, maximum: LAWYER_INVITE_MAX_TRIAL_DAYS, default: 30 },
          note: { type: "string", maxLength: 1000, description: "For other admins only" },
        },
      },
      responses: { 201: ok("Invited", ref("AdminLawyerInvite")), 400: err("Invalid body"), 403: err("Not an admin"), 409: err("EMAIL_HAS_ACCOUNT or EMAIL_HAS_FIRM_INVITE") },
    }),
  },
  "/admin/lawyer-invites/bulk": {
    post: op({
      tag: ADMIN_TAG,
      issue: LAWYER_INVITE_ISSUE,
      built: true,
      summary: "Invite several lawyers at once, with one trial length and note",
      description: `Up to ${LAWYER_INVITE_BULK_MAX} addresses. Each is invited as POST /admin/lawyer-invites would (its own row, email and audit entry), one after another; repeats are dropped. A refused address doesn't stop the rest: the answer is 200 with a result per address, invited (with the invitation) or failed with its code (INVALID_EMAIL, EMAIL_HAS_ACCOUNT, EMAIL_HAS_FIRM_INVITE). Under /admin/tenants/{code}, site comes from the path.`,
      body: {
        type: "object",
        required: ["emails"],
        properties: {
          emails: { type: "array", minItems: 1, maxItems: LAWYER_INVITE_BULK_MAX, items: { type: "string", maxLength: 254 } },
          site: { ...enumOf(LAWYER_COUNTRIES), description: "Required outside the tenant namespace" },
          trialDays: { type: "integer", minimum: 1, maximum: LAWYER_INVITE_MAX_TRIAL_DAYS, default: 30 },
          note: { type: "string", maxLength: 1000, description: "For other admins only; the same on every invitation" },
        },
      },
      responses: {
        200: ok("A result per address", {
          type: "object",
          required: ["results", "invited", "failed"],
          properties: {
            results: {
              type: "array",
              items: {
                type: "object",
                required: ["email", "status"],
                properties: {
                  email: { type: "string" },
                  status: { type: "string", enum: ["invited", "failed"] },
                  invite: { ...ref("AdminLawyerInvite"), description: "When invited, with emailSent" },
                  code: { type: "string", description: "When failed" },
                  message: { type: "string", description: "When failed" },
                },
              },
            },
            invited: { type: "integer" },
            failed: { type: "integer" },
          },
        }),
        400: err("Invalid body, or more than the maximum addresses"),
        403: err("Not an admin"),
      },
    }),
  },
  "/admin/lawyer-invites/{id}/resend": {
    post: op({
      tag: ADMIN_TAG,
      issue: LAWYER_INVITE_ISSUE,
      built: true,
      summary: "Send a lawyer invitation again, with a fresh link and 14 days, and optionally a new trial length",
      description: "Pending or expired invitations only (409 INVITE_NOT_PENDING). The old link stops working. Audited, with the trial length's change.",
      parameters: [idParam()],
      bodyOptional: true,
      body: { type: "object", properties: { trialDays: { type: "integer", minimum: 1, maximum: LAWYER_INVITE_MAX_TRIAL_DAYS } } },
      responses: { 200: ok("Sent again", ref("AdminLawyerInvite")), 400: err("Invalid body"), 403: err("Not an admin"), 404: err("No such invitation"), 409: err("INVITE_NOT_PENDING, EMAIL_HAS_ACCOUNT or EMAIL_HAS_FIRM_INVITE") },
    }),
  },
  "/admin/lawyer-invites/{id}/revoke": {
    post: op({
      tag: ADMIN_TAG,
      issue: LAWYER_INVITE_ISSUE,
      built: true,
      summary: "Revoke a lawyer invitation: its link stops working",
      description: "Pending or expired invitations only (409 INVITE_NOT_PENDING). Audited.",
      parameters: [idParam()],
      responses: { 200: ok("Revoked", ref("AdminLawyerInvite")), 403: err("Not an admin"), 404: err("No such invitation"), 409: err("INVITE_NOT_PENDING") },
    }),
  },
  "/lawyer-invites/{token}": {
    get: {
      ...op({
        tag: ADMIN_TAG,
        issue: LAWYER_INVITE_ISSUE,
        built: true,
        summary: "The lawyer app's sign-up page reading a lawyer invitation link (public)",
        description: "No sign-in. Rate-limited per IP. The same 404 INVITE_NOT_FOUND for a token that never existed and one a resend replaced.",
        parameters: [{ name: "token", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: ok("The invitation", ref("LawyerInviteLookup")), 404: err("INVITE_NOT_FOUND") },
      }),
      security: [],
    },
  },
  "/admin/practice-areas": {
    get: op({
      tag: ADMIN_TAG,
      issue: "practice areas",
      built: true,
      summary: "One site's practice areas, switched-off ones too",
      parameters: [{ name: "country", in: "query", required: true, schema: enumOf(LAWYER_COUNTRIES) }],
      responses: { 200: ok("Areas, in picker order", { type: "array", items: ref("AdminPracticeArea") }), 400: err("No country"), 403: err("Not an admin") },
    }),
    post: op({
      tag: ADMIN_TAG,
      issue: "practice areas",
      built: true,
      summary: "Add a practice area to a site's list",
      description: "Goes to the end of the list. A name already on the site, whatever its case, answers 409 PRACTICE_AREA_NAME_TAKEN. A caseArea the site doesn't have answers 400 UNKNOWN_CASE_AREA. Audited.",
      body: {
        type: "object",
        required: ["country", "name"],
        properties: { country: enumOf(LAWYER_COUNTRIES), name: { type: "string", maxLength: 100 }, caseArea: { type: "string", nullable: true, description: "One of the site's case area codes (400 UNKNOWN_CASE_AREA otherwise)" } },
      },
      responses: { 201: ok("Added", ref("AdminPracticeArea")), 400: err("Invalid body"), 403: err("Not an admin"), 409: err("PRACTICE_AREA_NAME_TAKEN") },
    }),
  },
  "/admin/practice-areas/reorder": {
    post: op({
      tag: ADMIN_TAG,
      issue: "practice areas",
      built: true,
      summary: "Reorder a site's practice areas",
      description: "`ids` is every area on the site, each once, in the new order (400 PRACTICE_AREA_ORDER_INCOMPLETE otherwise). Audited.",
      body: { type: "object", required: ["country", "ids"], properties: { country: enumOf(LAWYER_COUNTRIES), ids: { type: "array", items: { type: "string" } } } },
      responses: { 200: ok("The site's areas, reordered", { type: "array", items: ref("AdminPracticeArea") }), 400: err("Invalid body"), 403: err("Not an admin") },
    }),
  },
  "/admin/practice-areas/{id}": {
    patch: op({
      tag: ADMIN_TAG,
      issue: "practice areas",
      built: true,
      summary: "Rename, remap or switch a practice area on or off",
      description:
        "A rename shows on every lawyer holding the area at once, with no re-verification. Switching off hides the area from the picker and from matching; lawyers who hold it keep it. 409 PRACTICE_AREA_NAME_TAKEN, 400 UNKNOWN_CASE_AREA as on create. Audited.",
      parameters: [idParam()],
      body: {
        type: "object",
        minProperties: 1,
        properties: { name: { type: "string", maxLength: 100 }, caseArea: { type: "string", nullable: true, description: "One of the site's case area codes (400 UNKNOWN_CASE_AREA otherwise)" }, isActive: { type: "boolean" } },
      },
      responses: { 200: ok("Updated", ref("AdminPracticeArea")), 400: err("Invalid body"), 403: err("Not an admin"), 404: err("No such area"), 409: err("PRACTICE_AREA_NAME_TAKEN") },
    }),
    delete: op({
      tag: ADMIN_TAG,
      issue: "practice areas",
      built: true,
      summary: "Delete a practice area nobody holds",
      description: "409 PRACTICE_AREA_IN_USE when a lawyer holds it: switch it off instead. Audited.",
      parameters: [idParam()],
      responses: { 204: ok("Deleted"), 403: err("Not an admin"), 404: err("No such area"), 409: err("PRACTICE_AREA_IN_USE") },
    }),
  },
  "/admin/case-areas": {
    get: op({
      tag: ADMIN_TAG,
      issue: "case areas",
      built: true,
      summary: "One site's client case types, switched-off ones too",
      parameters: [{ name: "country", in: "query", required: true, schema: enumOf(LAWYER_COUNTRIES) }],
      responses: { 200: ok("Areas, in picker order", { type: "array", items: ref("AdminCaseArea") }), 400: err("No country"), 403: err("Not an admin") },
    }),
    post: op({
      tag: ADMIN_TAG,
      issue: "case areas",
      built: true,
      summary: "Add a client case type",
      description:
        "Goes to the end of the list. The code is upper-cased and must be capitals, digits or _ (400 CASE_AREA_CODE_INVALID), never PERSONAL_INJURY. 409 CASE_AREA_CODE_TAKEN or CASE_AREA_NAME_TAKEN (whatever its case). Audited.",
      body: {
        type: "object",
        required: ["country", "code", "name", "description"],
        properties: { country: enumOf(LAWYER_COUNTRIES), code: { type: "string", maxLength: 40 }, name: { type: "string", maxLength: 60 }, description: { type: "string", maxLength: 500 } },
      },
      responses: { 201: ok("Added", ref("AdminCaseArea")), 400: err("Invalid body"), 403: err("Not an admin"), 409: err("CASE_AREA_CODE_TAKEN or CASE_AREA_NAME_TAKEN") },
    }),
  },
  "/admin/case-areas/reorder": {
    post: op({
      tag: ADMIN_TAG,
      issue: "case areas",
      built: true,
      summary: "Reorder a site's client case types",
      description: "`ids` is every area on the site, each once, in the new order (400 CASE_AREA_ORDER_INCOMPLETE otherwise). Audited.",
      body: { type: "object", required: ["country", "ids"], properties: { country: enumOf(LAWYER_COUNTRIES), ids: { type: "array", items: { type: "string" } } } },
      responses: { 200: ok("The site's areas, reordered", { type: "array", items: ref("AdminCaseArea") }), 400: err("Invalid body"), 403: err("Not an admin") },
    }),
  },
  "/admin/case-areas/{id}": {
    patch: op({
      tag: ADMIN_TAG,
      issue: "case areas",
      built: true,
      summary: "Rename, redescribe or switch a client case type on or off",
      description: "The code never changes. Switching OTHER off answers 409 CASE_AREA_REQUIRED_OTHER. Audited.",
      parameters: [idParam()],
      body: {
        type: "object",
        minProperties: 1,
        properties: { name: { type: "string", maxLength: 60 }, description: { type: "string", maxLength: 500 }, isActive: { type: "boolean" } },
      },
      responses: { 200: ok("Updated", ref("AdminCaseArea")), 400: err("Invalid body"), 403: err("Not an admin"), 404: err("No such area"), 409: err("CASE_AREA_NAME_TAKEN or CASE_AREA_REQUIRED_OTHER") },
    }),
    delete: op({
      tag: ADMIN_TAG,
      issue: "case areas",
      built: true,
      summary: "Delete a client case type nothing uses",
      description: "409 CASE_AREA_IN_USE when a case has it or a practice area maps to it (details: cases, practiceAreas): switch it off instead. Never OTHER. Audited.",
      parameters: [idParam()],
      responses: { 204: ok("Deleted"), 403: err("Not an admin"), 404: err("No such area"), 409: err("CASE_AREA_IN_USE or CASE_AREA_REQUIRED_OTHER") },
    }),
  },
  "/admin/client-requests": {
    get: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#520", built: true,
      summary: "All client requests, filtered by status and age",
      description:
        "Newest first. unclaimedOver48h: still ROUTED with its 48h routing window over. matchedLawyers is counted for ROUTED requests (0 otherwise). Claims carry the lawyer, their firm, the outcome and the quote; release notes and decline reasons are left out.",
      parameters: [
        { name: "status", in: "query", schema: enumOf(CLIENT_REQUEST_STATUSES) },
        { name: "minAgeHours", in: "query", schema: { type: "integer" } },
        { name: "unclaimedOver48h", in: "query", schema: { type: "boolean" } },
        { name: "caseId", in: "query", schema: { type: "string" }, description: "One case's requests" },
        ...pageParams,
      ],
      responses: { 200: ok("Requests", page("AdminClientRequest")), 403: err("Not an admin") },
    }),
  },
  "/admin/client-requests/fees-summary": {
    get: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#520", built: true,
      summary: "Fees per lawyer or organization",
      description:
        "Paid charges created between from and to (both days included), most fees first. engagements counts paid per-case fees. A refunded charge still counts as paid; what was given back shows in refunds.",
      parameters: [
        { name: "groupBy", in: "query", schema: { type: "string", enum: ["lawyer", "organization"], default: "organization" } },
        { name: "from", in: "query", schema: { type: "string", format: "date" } },
        { name: "to", in: "query", schema: { type: "string", format: "date" } },
      ],
      responses: { 200: ok("Summary", { type: "array", items: ref("FeesSummaryRow") }), 403: err("Not an admin") },
    }),
  },
  "/admin/charges/{chargeId}": {
    get: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#520", built: true,
      summary: "One firm charge with its refunds",
      description: "Charge, plus organizationId, paymentIntentId, refundPending, refundable (0 when it can't be refunded) and refunds [{ id, amount, reason, status, externalId, failureReason, admin, createdAt }].",
      parameters: [idParam("chargeId")],
      responses: { 200: ok("Charge", ref("Charge")), 403: err("Not an admin"), 404: err("No such charge") },
    }),
  },
  "/admin/charges/{chargeId}/refund": {
    post: op({
      tag: ADMIN_TAG,
      issue: "ilovelawyer-api#520", built: true,
      summary: "Refund a per-case fee or top-up through Stripe",
      description:
        "Full when amount is left out, otherwise partial; more partial refunds may follow until nothing is left, and two admins at once can't give back more than was paid. Only a paid charge on a Stripe card: a DUMMY test card took no money. The charge becomes PARTIALLY_REFUNDED or REFUNDED as refunds go through; one Stripe hasn't finished stays PENDING until refund.updated. Gives back money only: the engagement carries on. Audited (admin.organization_charge.refunded) with the reason, in the firm's own audit log too, a failure included.",
      parameters: [idParam("chargeId")],
      body: { type: "object", required: ["reason"], properties: { amount: money(), reason: { type: "string", maxLength: 500 } } },
      responses: {
        200: ok("The charge, with the new refund", ref("Charge")),
        400: err("No reason, a bad amount, or REFUND_EXCEEDS_CHARGE"),
        403: err("Not an admin"),
        404: err("No such charge"),
        409: err("REFUND_NOT_SUPPORTED (test card), CHARGE_NOT_REFUNDABLE (not paid) or ALREADY_REFUNDED"),
        502: err("PAYMENT_PROVIDER_ERROR: Stripe refused; the refund is recorded FAILED and nothing is held"),
      },
    }),
  },
  "/users/me/wallet": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Your own wallet", parameters: [], responses: { 200: ok("The wallet", ref("Wallet")), 403: err("Not an OWNER or ADMIN of the firm") } }),
  },
  "/users/me/wallet/ledger": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Every movement in your own wallet, newest first", parameters: [...[], ...pageParams], responses: { 200: ok("A page of ledger entries") } }),
  },
  "/users/me/wallet/earnings": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "One earning per client payment", parameters: [...[], ...pageParams], responses: { 200: ok("A page of earnings", page("Earning")) } }),
  },
  "/users/me/wallet/withdrawals": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Withdrawals, newest first", parameters: [...[], ...pageParams], responses: { 200: ok("A page of withdrawals", page("Withdrawal")) } }),
    post: op({
      tag: WALLET_TAG,
      issue: "quotation payments", built: true,
      summary: "Withdraw to the bank",
      description: "Header Idempotency-Key (the same key returns the same withdrawal). At least the tenant's minimum, at most the available balance, with a payout account Stripe has enabled. The amount is reserved, transferred to the payee's Connect account and paid out; it's PAID on payout.paid, or back in AVAILABLE on payout.failed. Audited (wallet.withdrawal_requested).",
      parameters: [...[], { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 8, maxLength: 200 } }],
      body: { type: "object", required: ["amount"], properties: { amount: money() } },
      responses: { 201: ok("The withdrawal", ref("Withdrawal")), 400: err("WITHDRAWAL_BELOW_MINIMUM (details.minimum)"), 403: err("Not an OWNER or ADMIN of the firm"), 409: err("PAYOUT_ACCOUNT_REQUIRED, or INSUFFICIENT_BALANCE (details.available)") },
    }),
  },
  "/users/me/wallet/payout-account/onboarding-link": {
    post: op({
      tag: WALLET_TAG,
      issue: "quotation payments", built: true,
      summary: "Set up where payouts go",
      description: "Makes the payee's Stripe Connect Express account on first use, and returns Stripe's onboarding page (url null with the dummy provider, which is ready at once). returnUrl must be on the app's own address. Audited (wallet.payout_account_started).",
      parameters: [],
      body: { type: "object", required: ["returnUrl"], properties: { returnUrl: { type: "string" } } },
      responses: { 200: ok("Where to send the browser", { type: "object", properties: { url: { type: "string", nullable: true }, wallet: ref("Wallet") } }), 400: err("RETURN_URL_NOT_ALLOWED") },
    }),
  },
  "/users/me/wallet/payout-account/refresh": {
    post: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Read the payout account's state from Stripe again", parameters: [], responses: { 200: ok("The wallet", ref("Wallet")) } }),
  },
  "/organizations/{id}/wallet": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "The firm's wallet", parameters: [idParam()], responses: { 200: ok("The wallet", ref("Wallet")), 403: err("Not an OWNER or ADMIN of the firm") } }),
  },
  "/organizations/{id}/wallet/ledger": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Every movement in the firm's wallet, newest first", parameters: [...[idParam()], ...pageParams], responses: { 200: ok("A page of ledger entries") } }),
  },
  "/organizations/{id}/wallet/earnings": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "One earning per client payment", parameters: [...[idParam()], ...pageParams], responses: { 200: ok("A page of earnings", page("Earning")) } }),
  },
  "/organizations/{id}/wallet/withdrawals": {
    get: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Withdrawals, newest first", parameters: [...[idParam()], ...pageParams], responses: { 200: ok("A page of withdrawals", page("Withdrawal")) } }),
    post: op({
      tag: WALLET_TAG,
      issue: "quotation payments", built: true,
      summary: "Withdraw to the bank",
      description: "Header Idempotency-Key (the same key returns the same withdrawal). At least the tenant's minimum, at most the available balance, with a payout account Stripe has enabled. The amount is reserved, transferred to the payee's Connect account and paid out; it's PAID on payout.paid, or back in AVAILABLE on payout.failed. Audited (wallet.withdrawal_requested).",
      parameters: [...[idParam()], { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 8, maxLength: 200 } }],
      body: { type: "object", required: ["amount"], properties: { amount: money() } },
      responses: { 201: ok("The withdrawal", ref("Withdrawal")), 400: err("WITHDRAWAL_BELOW_MINIMUM (details.minimum)"), 403: err("Not an OWNER or ADMIN of the firm"), 409: err("PAYOUT_ACCOUNT_REQUIRED, or INSUFFICIENT_BALANCE (details.available)") },
    }),
  },
  "/organizations/{id}/wallet/payout-account/onboarding-link": {
    post: op({
      tag: WALLET_TAG,
      issue: "quotation payments", built: true,
      summary: "Set up where payouts go",
      description: "Makes the payee's Stripe Connect Express account on first use, and returns Stripe's onboarding page (url null with the dummy provider, which is ready at once). returnUrl must be on the app's own address. Audited (wallet.payout_account_started).",
      parameters: [idParam()],
      body: { type: "object", required: ["returnUrl"], properties: { returnUrl: { type: "string" } } },
      responses: { 200: ok("Where to send the browser", { type: "object", properties: { url: { type: "string", nullable: true }, wallet: ref("Wallet") } }), 400: err("RETURN_URL_NOT_ALLOWED") },
    }),
  },
  "/organizations/{id}/wallet/payout-account/refresh": {
    post: op({ tag: WALLET_TAG, issue: "quotation payments", built: true, summary: "Read the payout account's state from Stripe again", parameters: [idParam()], responses: { 200: ok("The wallet", ref("Wallet")) } }),
  },
  "/admin/settings/payout-settings": {
    get: op({ tag: ADMIN_TAG, issue: "quotation payments", built: true, summary: "Quotation payment terms per tenant", description: "The platform fee rate and minimum, the earnings hold and the minimum withdrawal, with the defaults and the limits an admin may set.", responses: { 200: ok("Every tenant's terms"), 403: err("Not a platform admin") } }),
  },
  "/admin/settings/tenants/{code}/payout-settings": {
    patch: op({
      tag: ADMIN_TAG,
      issue: "quotation payments", built: true,
      summary: "Change a tenant's quotation payment terms",
      description: "Any of platformFeeBps, minPlatformFeeMinor, earningsHoldDays, minWithdrawalMinor, within the limits (400 PAYOUT_SETTING_OUT_OF_RANGE). Reaches new quotes and withdrawals within about a minute; a sent quote keeps its fee. Audited (admin.settings.payout_settings_changed).",
      parameters: [{ name: "code", in: "path", required: true, schema: { type: "string", enum: ["UK", "PH", "KR"] } }],
      body: { type: "object", properties: { platformFeeBps: { type: "integer" }, minPlatformFeeMinor: { type: "integer" }, earningsHoldDays: { type: "integer" }, minWithdrawalMinor: { type: "integer" } } },
      responses: { 200: ok("Saved"), 400: err("PAYOUT_SETTING_OUT_OF_RANGE"), 403: err("Not a platform admin"), 404: err("Unknown tenant") },
    }),
  },
  "/admin/quotation-payments": {
    get: op({
      tag: ADMIN_TAG,
      issue: "quotation payments", built: true,
      summary: "Clients' quotation payments",
      description: "Payments that took money, newest first; every attempt with all=true, or one status with status.",
      parameters: [{ name: "status", in: "query", schema: enumOf(QUOTATION_PAYMENT_STATUSES) }, { name: "all", in: "query", schema: { type: "boolean" } }, ...pageParams],
      responses: {
        200: ok("A page of payments, each with its refunds (newest first), refundPending (on its way at Stripe), refundable / refundableServiceFee: what a refund may take now, 0 for a disputed or fully refunded one, and lawyerExit: the lawyer's Lawyer Exit after this payment, with their reason and notes (admins only)"),
        403: err("Not a platform admin"),
      },
    }),
  },
  "/admin/quotation-payments/{id}/refund": {
    post: op({
      tag: ADMIN_TAG,
      issue: "quotation payments", built: true,
      summary: "Refund a quotation payment",
      description:
        "Everything left when amount is left out, the platform fee included. Less is a partial refund out of the lawyer's service fee only (400 REFUND_EXCEEDS_CHARGE past it), and the platform fee is kept. The lawyer's earning is reversed by the service-fee part once the refund goes through (from PENDING, or AVAILABLE, which can go below zero). Through the provider the payment was taken with. Audited (admin.quotation_payment.refunded). The engagement carries on.",
      parameters: [idParam()],
      body: { type: "object", required: ["reason"], properties: { amount: money(), reason: { type: "string", maxLength: 500 } } },
      responses: { 200: ok("The payment with its refunds"), 400: err("REFUND_EXCEEDS_CHARGE"), 403: err("Not a platform admin"), 404: err("Payment not found"), 409: err("NOT_REFUNDABLE"), 502: err("REFUND_FAILED") },
    }),
  },
  "/admin/lawyer-exits": {
    get: op({
      tag: ADMIN_TAG,
      issue: "FORHU/ilovelawyer-app#972", built: true,
      summary: "Lawyer Exits: lawyers who stopped acting after the client paid",
      description: "OPEN (the default): every one not settled yet, newest first (AWAITING_REVIEW and NEEDS_ATTENTION wait on an admin). ALL, or one status.",
      parameters: [{ name: "status", in: "query", schema: { type: "string", enum: ["OPEN", "ALL", ...LAWYER_EXIT_STATUSES] } }, ...pageParams],
      responses: { 200: ok("A page of exits", page("LawyerExitForAdmin")), 403: err("Not a platform admin") },
    }),
  },
  "/admin/lawyer-exits/{id}": {
    get: op({ tag: ADMIN_TAG, issue: "FORHU/ilovelawyer-app#972", built: true, summary: "One Lawyer Exit", parameters: [idParam()], responses: { 200: ok("The exit", ref("LawyerExitForAdmin")), 403: err("Not a platform admin"), 404: err("Lawyer exit not found") } }),
  },
  "/admin/lawyer-exits/{id}/decide": {
    post: op({
      tag: ADMIN_TAG,
      issue: "FORHU/ilovelawyer-app#972", built: true,
      summary: "Decide a Lawyer Exit's refund",
      description:
        "Only while AWAITING_REVIEW (every paid exit starts there) or NEEDS_ATTENTION (a refund failed): 409 LAWYER_EXIT_NOT_OPEN otherwise. `refund` is what the client gets back: 0 settles it with nothing refunded; up to what's left of the lawyer's share is a partial refund out of it, and the platform fee is kept; everything left gives the platform fee back too (the reason wasn't good enough). 400 REFUND_EXCEEDS_CHARGE in between. 409 NOT_REFUNDABLE while the payment is disputed. Once settled, what's left of the lawyer's earning starts its hold, counted from the close. Audited (admin.lawyer_exit.decided, and the refund as admin.quotation_payment.refunded); the note stays on the exit.",
      parameters: [idParam()],
      body: { type: "object", required: ["refund"], properties: { refund: money(), note: { type: "string", maxLength: 1000 } } },
      responses: {
        200: ok("The exit", ref("LawyerExitForAdmin")),
        400: err("REFUND_EXCEEDS_CHARGE"),
        403: err("Not a platform admin"),
        404: err("Lawyer exit not found"),
        409: err("LAWYER_EXIT_NOT_OPEN, NOT_REFUNDABLE"),
        502: err("REFUND_FAILED: the exit is back in NEEDS_ATTENTION"),
      },
    }),
  },
  "/admin/wallets": {
    get: op({ tag: ADMIN_TAG, issue: "quotation payments", built: true, summary: "Every payee's wallet with its balances", parameters: pageParams, responses: { 200: ok("A page of wallets"), 403: err("Not a platform admin") } }),
  },
  "/admin/lawyer-subscriptions": {
    get: op({
      tag: ADMIN_TAG,
      issue: "lawyer subscriptions",
      built: true,
      summary: "Lawyers' monthly plan subscriptions",
      description:
        "One site's subscriptions (`tenant`), newest first. ALL (the default): everything but checkouts that were never paid. ACTIVE: paying, nothing changing. PAST_DUE: a renewal failed. CHANGING: cancelling or downgrading at the end of the period. ENDED: cancelled. PENDING: a checkout still open. `summary` covers every subscription on that site whatever the filter: active, monthly ({ amountMinor, currency }: what active ones bill at today's plan fees, in the site's plan currency, KRW on KR), pastDue, changing.",
      parameters: [
        { name: "tenant", in: "query", required: true, schema: { type: "string", enum: ["PH", "UK", "KR"] } },
        { name: "status", in: "query", schema: { type: "string", enum: ["ALL", "ACTIVE", "PAST_DUE", "CHANGING", "ENDED", "PENDING"] } },
        ...pageParams,
      ],
      responses: {
        200: ok("A page of subscriptions, each with its lawyer (and firm), plan (name, price { amountMinor, currency }, tenantCode), current period, cancelAtPeriodEnd and scheduledPlan (a downgrade at the period's end), with the summary"),
        400: err("No tenant, or an unknown one"),
        403: err("Not a platform admin"),
      },
    }),
  },
};
