import { isKrConsultationVersion } from "../markets/kr/consultation";
import { assertCaseFilingReviewed } from "./client-filing-audit.service";
import crypto from "crypto";
import type { ClientRequestStatus, Prisma } from "@prisma/client";
import ClientRequestRepo from "../repositories/client-request.repository";
import ClientRequestNotifySvc from "./client-request-notify.service";
import CaseAreaSvc from "./case-area.service";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import { redactionPeople, redactBrief, type RedactionContext } from "../utils/brief-redaction";
import { toAnonymisedIntake } from "../utils/client-intake-redaction";
import ClientIntakeRepo from "../repositories/client-intake.repository";
import { intakeFacts } from "../utils/client-intake-extract";
import { INTAKE_SOURCE_VALIDATION_VERSION } from "../utils/intake-document-provenance";
import { buildFactExcerptPack, wrapExtractedText } from "../utils/case-document-excerpts";
import { excerptsWithHandles } from "../utils/case-document-handles";
import type { AnonymisedIntake, CaseIntake } from "../types/client-intake";
import { REQUEST_URGENCIES, type RequestUrgency } from "../types/client-handoff";
import logger from "../utils/logger";

/** CaseBrief in the contract: what every matching lawyer sees before claiming. */
export interface CaseBrief {
  summary: string;
  /** The case's areas by name, as when the brief was written. */
  caseAreas: string[];
  ukJurisdiction: string | null;
  urgency: RequestUrgency;
  knownDeadline: string | null;
  clientNote: string;
  generatedAt: string;
  /** The client's intake (ClientIntakeSvc), redacted the same way `summary` and `clientNote`
   * are — never party names, document names or raw source ids. Null until the intake has run
   * at least once (ADR 0018). */
  intake: AnonymisedIntake | null;
}

/** Once a lawyer holds the request they've seen the names anyway, and the brief stops changing. */
const BRIEF_REFRESH_STATUSES: ClientRequestStatus[] = ["REQUESTED", "ROUTED"];

const MAX_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 2000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** How long a request with no brief is left before the sweep tries again (#1054): long enough for
 * the first background run to finish, and the wait between failed tries. */
export const BRIEF_RETRY_AFTER_MS = 5 * MINUTE_MS;
/** How long after routing a request may go without an AI brief before it's sent with a plain one
 * instead (writeFallback), so its lawyer still sees it inside their 24h. */
export const BRIEF_FALLBACK_AFTER_MS = 20 * MINUTE_MS;
/** Stored as the fallback brief's fingerprint: never a real one, so the next lawyer read tries the AI
 * again (current). */
export const FALLBACK_BRIEF_FINGERPRINT = "fallback";
/** The fallback brief's summary, in place of the AI's. */
export const FALLBACK_BRIEF_SUMMARY =
  "An AI summary of this case isn't available yet. The type of problem, the part of the UK and the client's own note are shown with this request.";
/** A deadline outside these is a misreading (the wrong year, #597), not a real one: dropped. */
const DEADLINE_MAX_PAST_DAYS = 365;
const DEADLINE_MAX_AHEAD_DAYS = 730;

/** A day as the client sees it, YYYY-MM-DD: UK time, so a message sent at 00:30 BST is that day. */
export function ukDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** Days from today (UK) to `day` (YYYY-MM-DD): negative once it has passed. */
function daysUntil(day: string, now: Date): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${ukDay(now)}T00:00:00Z`)) / DAY_MS);
}

/**
 * The urgency, from how many days away the nearest deadline is when that's known, as the prompt
 * defines it: URGENT within 7 days or past, SOON within 30. Further off, SOON can't be right, so
 * it's ROUTINE; URGENT stays, as the AI may know of something sooner (a hearing tomorrow). With no
 * deadline at all, the AI's own rating.
 */
export function urgencyFor(rated: RequestUrgency, days: number | null): RequestUrgency {
  if (days === null) return rated;
  if (days <= 7) return "URGENT";
  if (days <= 30) return rated === "URGENT" ? "URGENT" : "SOON";
  return rated === "URGENT" ? "URGENT" : "ROUTINE";
}

/** The AI's rough count of days to the nearest deadline: a whole number in the plausible range, or null. */
function plausibleDays(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const days = Math.round(value);
  return days < -DEADLINE_MAX_PAST_DAYS || days > DEADLINE_MAX_AHEAD_DAYS ? null : days;
}

/** A real calendar date, close enough to now to be one the client gave; otherwise null. */
function plausibleDeadline(value: unknown, now: Date): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== value) return null;
  const days = daysUntil(value, now);
  return days < -DEADLINE_MAX_PAST_DAYS || days > DEADLINE_MAX_AHEAD_DAYS ? null : value;
}

type BriefSource = NonNullable<Awaited<ReturnType<typeof ClientRequestRepo.findForBrief>>>;

/** What the brief is written from, without the parts that only change bookkeeping (Case.updatedAt
 * moves on every credit spent), so an unchanged case is never re-written. `intakeFingerprint` is
 * ClientIntakeSvc's own fingerprint for this case (CaseClientIntake.fingerprint) — folded in so a
 * brief also refreshes once the intake it quotes under `intake` has moved on, not only when the
 * case/chat basis above changes. Omitted (undefined) for a case with no intake run yet. */
export function briefFingerprint(source: BriefSource, latestMessageId: string | null, intakeFingerprint?: string | null): string {
  const c = source.case;
  const basis = JSON.stringify([
    INTAKE_SOURCE_VALIDATION_VERSION,
    c.caseName,
    CaseAreaSvc.clientPicks(c),
    c.ukJurisdiction,
    c.jurisdiction,
    c.clientSide,
    c.parties.map(p => [p.name, p.intakeToolDraft ? null : p.designation]),
    c.documents.map(d => [d.id, d.name, d.ragStatus, d.extractionRevision]),
    latestMessageId,
    source.note,
    intakeFingerprint ?? null,
  ]);
  return crypto.createHash("sha256").update(basis).digest("hex");
}

/** `extraPeople` is anyone ClientIntakeSvc's own extraction (CaseIntake.people) found named in the
 * conversation or a document who isn't already a registered case party — a witness in an email
 * thread, a company contact, a claims handler. Without this, a name that only ever appears inside
 * a document has nothing in `people` to match it: redactBrief only strips names it's told about,
 * never free text it hasn't seen before, so an unregistered name would reach the brief untouched. */
function redactionContext(source: BriefSource, extraPeople: { name: string; kind?: string }[] = [], aliases: string[] = []): RedactionContext {
  const people = redactionPeople(source.case.parties, extraPeople, "someone named in the case", aliases);
  for (const name of [source.client.name, source.client.username]) {
    if (name?.trim()) people.push({ name: name.trim(), label: "the client" });
  }
  return { people, documentNames: source.case.documents.map((d) => d.name) };
}

/** A request's site: its client's. Its brief is written for that site's lawyers. */
function siteOfBrief(source: BriefSource): "UK" | "KR" {
  return source.client?.tenant?.code === "KR" ? "KR" : "UK";
}

interface ConversationMessage {
  from: string;
  text: string;
  at: Date;
}

/** The AI is told today's date and when each message was sent, so it can place "on Tuesday" or "in
 * two months" in time and judge "within 7 days" (#597): without them it guessed the year.
 * `documentExcerpts` is the same text ClientIntakeSvc's own extraction reads — without it, this
 * summary resolves "last Wednesday" or any other document-only fact on its own, independently of
 * (and sometimes disagreeing with) what the Overview/Timeline the lawyer sees right next to it
 * already worked out from the document. */
function buildPrompt(source: BriefSource, caseAreas: string[], conversation: ConversationMessage[], documentExcerpts: string, now: Date, omitCaseTitle = false): string {
  const c = source.case;
  // A KR request's lawyers are Korean: the summary is for them, in Korean, with no part of the UK.
  const korean = siteOfBrief(source) === "KR";
  const details = [
    ...(omitCaseTitle ? [] : [`Case title: ${c.caseName}`]),
    `Type of problem: ${caseAreas.join(", ") || "not set"}`,
    ...(korean ? [] : [`Part of the UK: ${c.ukJurisdiction ?? "not set"}`]),
    `Town or city: ${c.jurisdiction ?? "not set"}`,
    `The client is: ${c.clientSide === "CLAIMANT" ? "bringing the complaint" : c.clientSide === "RESPONDENT" ? "responding to one" : "not set"}`,
    `Others involved: ${c.parties.filter(p => !p.intakeToolDraft).map(p => p.designation).join(", ") || "none listed"}`,
    `The client's note to the lawyer: ${source.note || "none"}`,
  ].join("\n");
  const chat = conversation.map((m) => `${m.from === "user" ? "Client" : "AI"} (${ukDay(m.at)}): ${m.text}`).join("\n\n");
  const today = ukDay(now);
  const audience = korean ? "Korean lawyers (변호사) in the Republic of Korea" : "UK solicitors";
  const writing = korean
    ? "Write for a Korean lawyer, in Korean (한국어), 200 to 450 characters"
    : "Write for a solicitor, in plain English, 80 to 180 words";
  return `You are preparing an anonymised case summary for ${audience} deciding whether to take on a new client.

Today's date is ${today}. Each message below shows the date it was sent. Work out any relative dates ("on Tuesday", "in two months") from those dates, or from a document's own dated content if the conversation doesn't give one — never guess one that isn't actually stated or computable.

${writing}: what happened and when, where things stand now, what the client wants, and anything time-sensitive. Use the document excerpts below (if any) the same way you use the conversation — do not write as if no documents were given when excerpts are provided. Refer to people only by their role (the client, the employer, the landlord, the seller), never by name. Do not mention document names, addresses, email addresses or phone numbers, or anyone's name that appears in a document. Do not give legal advice. Use only the case details, the conversation and the document excerpts below.

Then rate the urgency, counting from today: URGENT if a hearing, deadline or time limit is within 7 days or has passed, SOON if within 30 days, otherwise ROUTINE. Rate a rough time the same way: "in about two months" is ROUTINE, "in a couple of weeks" is SOON.

knownDeadline: only when the client gives a specific calendar date for a deadline, hearing or time limit, that date as YYYY-MM-DD. If they only give a rough time ("in about two months") or none, use null, and say what they said in the summary. Never work out a date yourself.

daysUntilDeadline: roughly how many days from today until the nearest deadline, hearing or time limit the client mentions, exact or rough ("in about two months" is about 60), as a whole number, negative if it has passed. null if they mention none.

Reply with only this JSON and nothing else:
{"summary": "...", "urgency": "ROUTINE", "knownDeadline": null, "daysUntilDeadline": null}

Case details:
${details}

Conversation between the client and the AI:
${chat || "(no conversation yet)"}

${documentExcerpts}`;
}

/** The AI's reply as { summary, urgency, knownDeadline }, or null when it isn't usable. A deadline
 * that isn't a real date, or is implausibly far from `now`, is dropped. The urgency follows the
 * deadline (urgencyFor) rather than the AI's own label: the date when the client gave one, else the
 * AI's rough count of days (daysUntilDeadline, never shown). */
export function parseBriefReply(reply: string, now: Date = new Date()): { summary: string; urgency: RequestUrgency; knownDeadline: string | null } | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: { summary?: unknown; urgency?: unknown; knownDeadline?: unknown; daysUntilDeadline?: unknown };
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  if (!summary) return null;
  const rated = (REQUEST_URGENCIES as readonly unknown[]).includes(parsed.urgency) ? (parsed.urgency as RequestUrgency) : "ROUTINE";
  const deadline = plausibleDeadline(parsed.knownDeadline, now);
  const days = deadline ? daysUntil(deadline, now) : plausibleDays(parsed.daysUntilDeadline);
  return { summary, urgency: urgencyFor(rated, days), knownDeadline: deadline };
}

/**
 * The anonymised brief for a client request (#508): an AI summary of the case and its chat, the
 * case areas, the part of the UK and the urgency, with no names and no documents. Written when
 * the request is made, and again if the case changes before a lawyer claims it. Whatever the AI
 * writes goes through redactBrief before it's stored, so nothing identifying reaches a lawyer even
 * if the AI slips.
 */
export default class ClientRequestBriefSvc {
  /** Writes (or rewrites) the brief. Never throws: a failure is stored as briefError, and the sweep
   * tries again (retryDue), as does a lawyer opening a request that has one already (current). */
  static async generate(requestId: string): Promise<CaseBrief | null> {
    const source = await ClientRequestRepo.findForBrief(requestId);
    if (!source) return null;
    await assertCaseFilingReviewed(source.caseId);
    if (source.disclosure) return source.brief as unknown as CaseBrief;
    if (isKrConsultationVersion(source.consentVersion)) return source.brief as unknown as CaseBrief;
    try {
      const { conversation, latestMessageId } = await ClientRequestBriefSvc.conversationOf(source);
      const session = await getChatWonderSessionId();
      const now = new Date();
      const site = siteOfBrief(source);
      // The site's own area names (KR's are Korean).
      const caseAreas = (await CaseAreaSvc.refsOf(CaseAreaSvc.clientPicks(source.case), site)).map((a) => a.name);
      const ready = source.case.documents.filter((d) => d.ragStatus === "READY").map((d) => ({ id: d.id, name: d.name }));
      const pack = ready.length ? await buildFactExcerptPack(ready) : { text: "", chunkIds: [], factCount: 0 };
      const documentExcerpts = ready.length
        ? wrapExtractedText("Use only these excerpts and the documents listed above.", excerptsWithHandles(pack.text, ready))
        : "";
      const storedIntake = await ClientIntakeRepo.find(source.caseId);
      const intakeData = (storedIntake?.data as unknown as CaseIntake | null) ?? null;
      const prompt = buildPrompt(source, caseAreas, conversation, documentExcerpts, now, intakeData?.useCaseAreaForBriefTitle);
      const currentFacts = intakeData?.formFields
        ? `\nCurrent case file (source data): ${JSON.stringify(intakeFacts(intakeData))}\nUse the client's latest corrections for their account. Attribute any disagreement to its source. Keep the brief anonymous.` : "";
      const reply = await callChatWonderRest(prompt + currentFacts, session, undefined, site, {
        audience: "clients", usage: { feature: "clientRequestBrief", userId: source.clientId, caseId: source.caseId },
      });
      const parsed = parseBriefReply(String(reply.response ?? reply.intermediate_response ?? ""), now);
      if (!parsed) throw new Error("The AI's reply had no usable summary");

      const ctx = redactionContext(source, intakeData?.people, storedIntake?.redactionAliases);
      const brief: CaseBrief = {
        summary: redactBrief(parsed.summary, ctx),
        caseAreas,
        ukJurisdiction: site === "UK" ? source.case.ukJurisdiction : null,
        urgency: parsed.urgency,
        knownDeadline: parsed.knownDeadline,
        clientNote: redactBrief(source.note, ctx),
        generatedAt: new Date().toISOString(),
        intake: intakeData ? toAnonymisedIntake(intakeData, ctx) : null,
      };
      await ClientRequestRepo.saveBrief(requestId, {
        brief: brief as unknown as Prisma.InputJsonValue,
        briefFingerprint: briefFingerprint(source, latestMessageId, storedIntake?.fingerprint),
        briefGeneratedAt: new Date(brief.generatedAt),
      });
      // Lawyers are told once there's a brief to read (#510). Only the first time: announcing is
      // guarded, so a rewrite of an announced request tells nobody again.
      ClientRequestNotifySvc.announceInBackground(requestId);
      return brief;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("Client request brief: generation failed", { requestId, err: message });
      await ClientRequestRepo.saveBrief(requestId, { briefError: message.slice(0, 500) });
      return null;
    }
  }

  /** The brief as a lawyer should see it now: rewritten first if the case changed (or the last try
   * failed) and no lawyer is on the request. Several lawyers (phase 5): the request stays ROUTED while
   * they're on it, so it's the open claims that freeze it, not the status. For the lawyer-facing
   * reads (#509, #511). */
  static async current(requestId: string, refresh = true): Promise<CaseBrief | null> {
    const source = await ClientRequestRepo.findForBrief(requestId);
    if (!source) return null;
    await assertCaseFilingReviewed(source.caseId);
    if (source.disclosure) return source.brief as unknown as CaseBrief;
    const stored = source.brief as unknown as CaseBrief | null;
    if (isKrConsultationVersion(source.consentVersion)) return stored;
    if (!BRIEF_REFRESH_STATUSES.includes(source.status) || source.claims.length > 0) return stored;
    const { latestMessageId } = await ClientRequestBriefSvc.conversationOf(source);
    const intakeFingerprint = (await ClientIntakeRepo.find(source.caseId))?.fingerprint;
    if (stored && source.briefFingerprint === briefFingerprint(source, latestMessageId, intakeFingerprint)) return stored;
    if (!refresh) return null;
    const rebuilt = await ClientRequestBriefSvc.generate(requestId);
    if (rebuilt || !stored) return rebuilt;
    return ClientRequestBriefSvc.writeFallback(requestId);
  }

  /** A plain brief, written without the AI, for a request the AI couldn't summarise in time
   * (BRIEF_FALLBACK_AFTER_MS): the case's areas, its part of the UK, the client's note and intake,
   * redacted as the AI's brief would be. Announced like any brief. Its fingerprint never matches, so
   * a lawyer opening the request has the AI try again first (current). */
  static async writeFallback(requestId: string): Promise<CaseBrief | null> {
    const source = await ClientRequestRepo.findForBrief(requestId);
    if (!source || isKrConsultationVersion(source.consentVersion)) return null;
    await assertCaseFilingReviewed(source.caseId);
    if (source.disclosure) return source.brief as unknown as CaseBrief;
    const site = siteOfBrief(source);
    const caseAreas = (await CaseAreaSvc.refsOf(CaseAreaSvc.clientPicks(source.case), site)).map((a) => a.name);
    const storedIntake = await ClientIntakeRepo.find(source.caseId);
    const intakeData = (storedIntake?.data as unknown as CaseIntake | null) ?? null;
    const ctx = redactionContext(source, intakeData?.people, storedIntake?.redactionAliases);
    const brief: CaseBrief = {
      summary: FALLBACK_BRIEF_SUMMARY,
      caseAreas,
      ukJurisdiction: site === "UK" ? source.case.ukJurisdiction : null,
      urgency: "ROUTINE",
      knownDeadline: null,
      clientNote: redactBrief(source.note, ctx),
      generatedAt: new Date().toISOString(),
      intake: intakeData ? toAnonymisedIntake(intakeData, ctx) : null,
    };
    await ClientRequestRepo.saveBrief(requestId, {
      brief: brief as unknown as Prisma.InputJsonValue,
      briefFingerprint: FALLBACK_BRIEF_FINGERPRINT,
      briefGeneratedAt: new Date(brief.generatedAt),
    });
    logger.warn("Client request brief: sent with the fallback brief", { requestId });
    ClientRequestNotifySvc.announceInBackground(requestId);
    return brief;
  }

  /** The sweep's step for requests with no brief (#1054): the AI tries again, and once a request has
   * waited BRIEF_FALLBACK_AFTER_MS since routing, a failed try gives it the fallback brief, so it
   * reaches its lawyer. A request's lawyer can't see it until it has a brief. Returns how many got one. */
  static async retryDue(now: Date = new Date()): Promise<number> {
    let written = 0;
    for (const due of await ClientRequestRepo.findBriefless(new Date(now.getTime() - BRIEF_RETRY_AFTER_MS), now)) {
      try {
        const since = (due.routedAt ?? due.createdAt).getTime();
        const brief = (await ClientRequestBriefSvc.generate(due.id)) ?? (now.getTime() - since >= BRIEF_FALLBACK_AFTER_MS ? await ClientRequestBriefSvc.writeFallback(due.id) : null);
        if (brief) written++;
      } catch (err) {
        logger.error("Client request brief: retry failed", { requestId: due.id, err });
      }
    }
    return written;
  }

  /** Starts writing the brief without holding up the request (POST /client/lawyer-requests). */
  static generateInBackground(requestId: string): void {
    ClientRequestBriefSvc.generate(requestId).catch((err) => logger.error("Client request brief: background run failed", { requestId, err }));
  }

  private static async conversationOf(source: BriefSource) {
    const messages = (await IntakeChatRepo.listByCase(source.caseId)).filter((m) => m.role === "user" || m.role === "assistant");
    return {
      conversation: messages.slice(-MAX_MESSAGES).map((m): ConversationMessage => ({ from: m.role, text: m.content.slice(0, MAX_MESSAGE_CHARS), at: m.createdAt })),
      latestMessageId: messages.at(-1)?.id ?? null,
    };
  }
}
