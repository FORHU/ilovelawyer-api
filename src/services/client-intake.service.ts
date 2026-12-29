import { siteDay } from "../utils/client-site-day";
import { isGapChoice } from "../utils/intake-reply-choices";
import crypto from "crypto";
import type { ClientWorkspace } from "./client-case.service";
import ClientIntakeRepo, { isOldWording, knewRecordings, lacksFormNote, type ClientIntakeCaseSource } from "../repositories/client-intake.repository";
import ClientCaseRepo, { type ClientCaseRow } from "../repositories/client-case.repository";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import LlmUsageRepo from "../repositories/llm-usage.repository";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import AiGenerationJobRepo from "../repositories/ai-generation-job.repository";
import HttpError from "../utils/http-error";
import { isJobStale } from "../utils/ai-generation-lock.utils";
import { CLIENT_INTAKE_AI_BUDGET_USD, CLIENT_INTAKE_DAILY_CAP } from "../config";
import { CLIENT_STORY_MAX_LENGTH } from "../constants/client-case.constants";
import { clientAiUnlimited } from "../constants/client-sites.constants";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import CaseAccess from "../utils/case-access";
import { isLawyerReadinessJevEnabled } from "../utils/lawyer-readiness-jev";
import { assessedBasics, caseBasics } from "../utils/client-intake-basics";
import { intakeReaderEvidence } from "./intake-document-context";
import { reviewDocumentClaims, sourcedOverview } from "./intake-claim-review";
import { INTAKE_SOURCE_VALIDATION_VERSION } from "../utils/intake-document-provenance";
import { formNoteRevision, formNoteText, withOneFormSource } from "../utils/intake-form-note";
import { assertCaseFilingReviewed } from "./client-filing-audit.service";
import { sealClientSummary, withClientSummary } from "../utils/client-summary";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import { reviewPartyRoles } from "./intake-party-review";
import ClientIntakeTranslationSvc from "./client-intake-translation.service";
import { supersededAccountItems } from "./intake-account-review";
import { retainSourcedIntake } from "../utils/client-intake-retention";
import { withoutSuggestedReplies } from "../utils/client-conversation-turn";
import { buildIntakePrompt, parseIntakeReply, withoutMisfitLanguage, fitsOutputLanguage, participantKind, caseDetailsPeople, deriveFormFields, hasStoryPlaceholderDetails, incidentTownInstruction, parseIncidentTown, mergeCaseParticipants, partiesOf, answeredUkRegion, type IntakeMessageInput } from "../utils/client-intake-extract";
import { OTHER_CASE_AREA } from "../constants/case-area.constants";
import { confirmedDocumentNote, openDocumentNote } from "../repositories/document-note.repository";
import { answeredQuestion } from "./evidence-question.service";
import { withoutKnownYears } from "../utils/intake-known-dates";
import { checkedPeople, withoutUnnamedTwins } from "../utils/intake-people";
import { isPersonName, isRecording } from "../utils/recording";
import type { CaseIntake, IntakeCompleteness, IntakeFormFields, IntakeItem } from "../types/client-intake";
import logger from "../utils/logger";
import { openPlan } from "../repositories/case-questions.repository";
import { applyFactEdits } from "../utils/client-question-turn";
import { diffDocumentIds } from "../utils/ready-set-fingerprint";
import { LANGUAGE_NAME, languageOf, ukPlaceChipOf, type PlanLanguage } from "../utils/client-questions-plan";
import { currentAppLanguage } from "../context/app-language";
import CaseAreaSvc, { type CaseAreaRef } from "./case-area.service";
import ClientJobNoticesSvc from "./client-job-notices.service";

const MAX_MESSAGES = 60;
type PartyRoleCorrection = { name: string; designation: string; at: Date };
const MAX_MESSAGE_CHARS = 1500;

/** "story": a new client's story, or their fix to it (ClientStorySvc), read before any chat.
 * "questions": after the last of the Questions step (ClientQuestionsSvc), once over every answer.
 * "evidence": the evidence step's Done (ClientEvidenceSvc), once over the new proof and its notes. */
export type IntakeRefreshReason = "chat" | "document" | "case-details" | "manual" | "story" | "questions" | "evidence" | "wording";

/**
 * The client app's Intake tab (docs/plans/client-side-compressed-meteor.md §3.1): one AI
 * extraction of the case, its chat and its READY documents into a traceable CaseIntake —
 * people, a timeline, facts, goals, concerns, questions for a lawyer, stated deadlines, missing
 * information and conflicts, each with its sources. Replaces ClientOverviewSvc's helps/mayHurt/
 * computed key dates, which were lawyer case-assessment content with no place in a secretary
 * app. The lawyer's Terminal pipeline (CaseStrategySvc, CaseFindingAiSvc) is untouched — nothing
 * here reads or writes it.
 *
 * Fingerprinted like ClientRequestBriefSvc's brief: unchanged case -> no AI call. Automatic
 * triggers (a chat reply finishing, a document going READY, an edit to the case details) never
 * count against the daily cap, only a client's own Update press does — both count against the
 * per-case AI budget.
 */
export default class ClientIntakeSvc {
  /** Manual Update (POST .../intake/refresh). Two quick presses return the same running job
   * rather than starting two, same idiom as ClientOverviewSvc.beginQueued. */
  static async beginQueued(workspace: ClientWorkspace, userId: string, caseId: string): Promise<CaseIntake> {
    await ClientIntakeSvc.assertOwned(workspace, caseId);

    const already = await AiGenerationLockSvc.getStatus(caseId, "clientIntake");
    if (already?.status === "IN_PROGRESS" && !isJobStale(already)) {
      return ClientIntakeSvc.get(workspace, caseId, userId);
    }

    // A KR case has no AI budget or daily cap (clientAiUnlimited).
    if (!clientAiUnlimited(workspace.tenantCode)) {
      const spentUsd = await LlmUsageRepo.sumCostUsd(caseId);
      if (spentUsd >= CLIENT_INTAKE_AI_BUDGET_USD) {
        throw new HttpError("This case has reached its AI usage limit for the intake summary.", 402, "INTAKE_BUDGET_REACHED");
      }

      const claim = await ClientIntakeRepo.claimDailyRun(caseId, new Date(), CLIENT_INTAKE_DAILY_CAP);
      if (!claim) {
        throw new HttpError("You've reached today's limit for updating this case's intake summary.", 429, "INTAKE_DAILY_LIMIT", {
          nextUpdateAt: nextUtcMidnight().toISOString(),
        });
      }
    }

    const lock = await ClientIntakeSvc.claimLock(caseId);
    if (!lock) return ClientIntakeSvc.get(workspace, caseId, userId);
    await ClientIntakeSvc.enqueue(caseId, userId, lock.startedAt, currentAppLanguage());
    return ClientIntakeSvc.get(workspace, caseId, userId);
  }

  private static async assertOwned(workspace: ClientWorkspace, caseId: string): Promise<void> {
    const row = await ClientCaseRepo.findById(caseId, workspace.id);
    if (!row) throw new HttpError("Case not found", 404);
  }

  /** The automatic triggers: after a chat reply finishes, after a document goes READY, or after
   * the case details change. Never throws — a guard that stops it here just means no run starts
   * now; the client can still press Update. Skips entirely when nothing's actually changed
   * (fingerprint match), so an idle case never spends AI budget on a no-op re-run. */
  /** True when a run was queued. */
  static async scheduleAuto(caseId: string, userId: string, reason: IntakeRefreshReason, language: PlanLanguage | undefined = currentAppLanguage()): Promise<boolean> {
    try {
      const source = await ClientIntakeRepo.findCaseForIntake(caseId);
      if (!source) return false;
      const { latestMessageId, messageDigests } = await ClientIntakeSvc.conversationOf(source);
      const fp = await fingerprintOf(source, latestMessageId);
      const stored = await ClientIntakeRepo.find(caseId);
      const { stale, readAgain } = snapshotState(stored, source.documents, fp, source.notes);
      if (stored?.fingerprint === fp && !stored.needsValidation && !messagesChanged(stored.messageDigests, messageDigests) && !stale && !readAgain) return false;

      if (!clientAiUnlimited(source.organization?.tenant.code)) {
        const spentUsd = await LlmUsageRepo.sumCostUsd(caseId);
        if (spentUsd >= CLIENT_INTAKE_AI_BUDGET_USD) {
          logger.info("Client intake: automatic run skipped, case AI budget reached", { caseId, reason });
          return false;
        }
      }
      const lock = await ClientIntakeSvc.claimLock(caseId);
      if (!lock) return false;

      await ClientIntakeSvc.enqueue(caseId, userId, lock.startedAt, language, reason === "story");
      return true;
    } catch (err) {
      logger.error("Client intake: failed to schedule automatic run", { err, caseId, reason });
      return false;
    }
  }

  private static async enqueue(caseId: string, userId: string, startedAt?: Date, language?: PlanLanguage, storyRead = false): Promise<void> {
    try {
      const AiGenerationQueue = (await import("../queues/ai-generation.queue")).default;
      AiGenerationQueue.enqueue({ kind: "clientIntake", caseId, userId, ...(startedAt && { intakeStartedAt: startedAt.toISOString() }), ...(language && { language }), ...(storyRead ? { storyRead } : {}) });
    } catch {
      const message = "The intake worker is unavailable. Please try again later.";
      await AiGenerationLockSvc.finish(caseId, "clientIntake", "FAILED", message, startedAt);
      throw new HttpError(message, 503, "INTAKE_WORKER_UNAVAILABLE");
    }
  }

  private static async claimLock(caseId: string, expected?: { startedAt: Date; status: string }) {
    try {
      let startedAt: Date | undefined;
      await AiGenerationLockSvc.begin(caseId, "clientIntake", expected, value => { startedAt = value; });
      return { startedAt };
    } catch (err) {
      // Already running — the run in flight will produce the current result either way.
      if (err instanceof HttpError && err.statusCode === 409) return null;
      throw err;
    }
  }

  /** Run by AiGenerationQueue's worker once beginQueued/scheduleAuto has claimed the lock.
   * [storyRead]: the run reads a new story or a fix to it, so the client is told when it is done
   * (in the bell, and on their phone): they may have left the app while it was read. */
  static async runQueued(caseId: string, userId: string, intakeStartedAt?: string, language?: PlanLanguage, storyRead = false): Promise<void> {
    let owner: Date | undefined;
    if (intakeStartedAt) {
      const job = await AiGenerationLockSvc.getStatus(caseId, "clientIntake");
      if (!job || job.startedAt.toISOString() !== intakeStartedAt || job.status === "DONE") return;
      if (job.status === "FAILED") {
        const retry = await ClientIntakeSvc.claimLock(caseId, job);
        if (!retry) return;
        owner = retry.startedAt;
      } else owner = job.startedAt;
    }
    await AiGenerationLockSvc.finishWith(caseId, "clientIntake", () => ClientIntakeSvc.generateInner(caseId, userId, owner, language), owner);
    if (storyRead) await ClientJobNoticesSvc.storyRead(caseId);
    // A document or message may have arrived while the previous snapshot was being read.
    await ClientIntakeSvc.scheduleAuto(caseId, userId, "chat", language);
  }

  private static async generateInner(caseId: string, userId: string, owner?: Date, appLanguage?: PlanLanguage): Promise<void> {
    await assertCaseFilingReviewed(caseId);
    let source = await ClientIntakeRepo.findCaseForIntake(caseId);
    if (!source) return;

    const { messages, latestMessageId, messageDigests } = await ClientIntakeSvc.conversationOf(source);
    const userIds = Object.keys(messageDigests);
    const plan = openPlan(source.clientQuestions?.plan ?? null);
    if (plan?.turns?.length && latestMessageId) {
      const { default: ClientQuestionsSvc } = await import("./client-questions.service");
      if (await ClientQuestionsSvc.reviewSavedMessages(caseId, userId, latestMessageId, plan)) {
        source = await ClientIntakeRepo.findCaseForIntake(caseId);
        if (!source) return;
      }
    }
    let fingerprint = await fingerprintOf(source, latestMessageId);
    const prior = await ClientIntakeRepo.find(caseId);
    const sourceStillMatches = async () => {
      if (owner) {
        const job = await AiGenerationLockSvc.getStatus(caseId, "clientIntake");
        if (job?.status !== "IN_PROGRESS" || job.startedAt.getTime() !== owner.getTime()) return false;
      }
      const live = await ClientIntakeRepo.findCaseForIntake(caseId);
      if (!live) return false;
      const current = await ClientIntakeSvc.conversationOf(live);
      return !messagesChanged(messageDigests, current.messageDigests) && fingerprint === await fingerprintOf(live, current.latestMessageId);
    };
    const attachedDocumentCount = source.documents.length;
    const ready = source.documents.filter((d) => d.ragStatus === "READY");

    // A case made from a story still has a title cut from it and the "Other" area: this run also
    // suggests real ones (from the site's own areas), applied below.
    const firstMessage = messages.find((m) => m.role === "user")?.text ?? null;
    const placeholder = hasStoryPlaceholderDetails({ title: source.caseName, caseAreaCodes: source.caseAreas }, firstMessage, OTHER_CASE_AREA);
    const suggestion = placeholder ? await ClientIntakeSvc.suggestionContext(userId) : null;

    // Captured once and reused for #157's formFields.typeOfAction below, so a case with several
    // areas isn't labelled twice for the one run.
    let caseAreaNames = (await CaseAreaSvc.refsOf(source.caseAreas)).map((a) => a.name);

    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    // One language for every client-visible field: the one chosen in the app; when a run has none
    // (a document finished reading), the one the last run used, else the language of the story.
    const priorFile = prior?.data as unknown as CaseIntake | null | undefined;
    const outputLanguage: PlanLanguage = appLanguage ?? priorFile?.storyLanguage ?? languageOf(firstMessage ?? formNoteText(source.notes), tenantCode);
    // The KR app switches between Korean and English, so a title suggested there comes in both.
    const titleAlsoIn = tenantCode !== "KR" ? undefined : outputLanguage === "ko" ? "en" : "ko";
    const corrections = openPlan(source.clientQuestions?.plan ?? null)?.turns?.filter(turn => turn.messageId && turn.edits?.length) ?? [];
    let parsed: ReturnType<typeof parseIntakeReply> = null;
    let misheardNames: string[] = [];
    try {
      const { documents, context: documentExcerpts } = await intakeReaderEvidence(caseId, ready);
      const prompt = buildIntakePrompt({
        tenantCode,
        caseDetails: {
          title: source.caseName,
          caseAreas: caseAreaNames,
          ukJurisdiction: source.ukJurisdiction,
          outsideUk: source.outsideUk,
          where: source.jurisdiction,
          side: source.clientSide,
          notes: source.notes,
        },
        parties: source.parties.filter(p => !p.intakeToolDraft && p.intakeToolDraft !== null),
        messages,
        documents: ready.map((d) => {
          const row = source!.documents.find((x) => x.id === d.id);
          return { ...d, note: tenantCode === "KR" ? confirmedDocumentNote(row)?.note ?? null : openDocumentNote(row?.clientNote),
            answered: answeredQuestion(row?.evidenceQuestion) };
        }),
        documentExcerpts,
        attachedDocumentCount,
        today: siteDay(new Date(), tenantCode),
        language: outputLanguage,
        suggestFrom: suggestion?.areas,
        titleAlsoIn,
      });

      const corrected = corrections.map((turn) => ({ clientMessage: turn.answer, edits: turn.edits!.map(edit => edit.people
          ? { detail: edit.detail, people: edit.people, evidence: edit.evidence, replace: edit.replace }
          : edit) }));
      const instructions = corrected?.length ? `\nAccepted changes (source data):\n${JSON.stringify(corrected)}\nEnd of source data. Return the full extraction object described above, including the current summary, people, timeline, facts and goals. Use the corrected name in the current summary and facts. The transcript preserves earlier spellings; only mention one in the brief when independent evidence actually disagrees. Apply the latest client account and preserve contrary documentary evidence.` : "";
      let wrongLanguage = "";
      let withLinesDropped: ReturnType<typeof parseIntakeReply> = null;
      for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
        const retry = attempt ? `\nThe last response was unusable. Return one complete JSON case file with the requested source handles. Omit markdown and commentary.${wrongLanguage}` : "";
        const reply = await callChatWonderRest(prompt + instructions + retry, await getChatWonderSessionId(), undefined, tenantCode, {
          audience: "clients", usage: { feature: "clientIntake", userId, caseId },
        });
        const candidate = parseIntakeReply(String(reply.response ?? reply.intermediate_response ?? ""), documents, messages, suggestion?.areas.map((a) => a.code), source.notes);
        if (!candidate) continue;
        // A line in another language than the rest of the file: ask once more, then drop those lines
        // rather than show a mix (a wrong-language title is never applied).
        const { parsed: clean, dropped } = withoutMisfitLanguage(candidate, outputLanguage);
        if (dropped && attempt === 0) {
          withLinesDropped = clean;
          wrongLanguage = ` Every client-visible field must be written in ${LANGUAGE_NAME[outputLanguage]}; some were not.`;
          continue;
        }
        parsed = clean;
      }
      // The retry failed outright: use the first run with its wrong-language lines taken out.
      parsed ??= withLinesDropped;
      const recordings = new Set(documents.filter(isRecording).map(d => d.id));
      const recordingPeople = parsed?.people.filter(p => p.sources.some(s => recordings.has(s.documentId ?? ""))).map(p => p.name) ?? [];
      if (parsed) await reviewDocumentClaims(parsed, documents, messages, async prompt => {
        const reply = await callChatWonderRest(prompt, await getChatWonderSessionId(), undefined, tenantCode,
          { audience: "clients", usage: { feature: "clientIntake", userId, caseId } });
        return String(reply.response ?? reply.intermediate_response ?? "");
      }, source.notes, { language: outputLanguage, parties: source.parties.filter(p => !p.intakeToolDraft && p.intakeToolDraft !== null).map(p => p.name) });
      const candidates = parsed?.people.filter(p => !["client", "witness"].includes(participantKind(p))) ?? [];
      // Nothing here shows these names, but the recording goes on saying them: they stay redacted.
      misheardNames = [...new Set([...prior?.misheardNames ?? [], ...parsed?.misheardNames ?? [], ...recordingPeople.filter(name => isPersonName(name) && !parsed?.people.some(p => p.name === name))])];
      if (parsed && prior?.data && (prior.data as unknown as CaseIntake).sourceValidationVersion === INTAKE_SOURCE_VALIDATION_VERSION) {
        const unchanged = userIds.filter(id => !prior.messageDigests || prior.messageDigests[id] === messageDigests[id]);
        retainSourcedIntake(parsed, prior.data as unknown as CaseIntake, new Set(unchanged), ready, userIds, formNoteRevision(source.notes),
          knewRecordings(prior.wording));
      }
      const clientMessages = messages.filter(m => m.role === "user").map(m => m.text);
      const priorOpponents = source.parties.filter(p => p.designation === "Opposing party" &&
        !parsed?.people.some(person => person.name.toLowerCase() === p.name.toLowerCase()) &&
        clientMessages.some(text => text.toLowerCase().includes(p.name.toLowerCase())));
      const toReview = [...candidates, ...priorOpponents.map(p => ({ name: p.name, role: p.designation }))];
      if (toReview.length > 1 || (toReview.length && source.parties.length && clientMessages.length > 1)) {
        const changes: PartyRoleCorrection[] = [];
        const roles = await reviewPartyRoles(toReview, [...clientMessages, source.notes ?? "", documentExcerpts].filter(Boolean), clientMessages, async instruction => {
          const decision = await callChatWonderRest(instruction, await getChatWonderSessionId(), undefined, tenantCode,
            { audience: "clients", usage: { feature: "clientIntake", userId, caseId } });
          return String(decision.response ?? decision.intermediate_response ?? "");
        }, (name, role, quote) => {
          const message = messages.filter(m => m.role === "user" && m.text.includes(quote)).at(-1);
          if (message) changes.push({ name, designation: role === "opponent" ? "Opposing party" : "Other", at: message.at });
        });
        for (const candidate of candidates) candidate.kind = roles.get(candidate.name) ?? candidate.kind;
        if (changes.length && await sourceStillMatches()) {
          const ClientCaseSvc = (await import("./client-case.service")).default;
          const workspace = suggestion?.workspace ?? await ClientCaseSvc.workspaceFor(userId, "");
          if (await ClientIntakeSvc.storePartyCorrections(workspace, userId, caseId, changes)) {
            const updated = await ClientIntakeRepo.findCaseForIntake(caseId);
            if (!updated) return;
            source = { ...source, parties: updated.parties };
            fingerprint = await fingerprintOf(source, latestMessageId);
          }
        }
      }
      if (parsed && (prior?.data || corrections.length || parsed.incidentTown?.correctionMessageId)) {
        const lists = ["facts", "goals", "concerns", "questionsForLawyer", "timeline", "deadlines", "storySoFar",
          "relationship", "roleAndTerms", "reasonGiven", "currentStatus"] as const;
        const items = lists.flatMap(key => parsed![key] as CaseIntake["facts"]);
        const withdrawn = await supersededAccountItems(items, messages, async instruction => {
          const review = await callChatWonderRest(instruction, await getChatWonderSessionId(), undefined, tenantCode,
            { audience: "clients", usage: { feature: "clientIntake", userId, caseId } });
          return String(review.response ?? review.intermediate_response ?? "");
        }, new Map(userIds.map((id, position) => [id, position])));
        for (const key of lists) {
          const list = parsed[key];
          for (let i = list.length - 1; i >= 0; i--) if (withdrawn.has(list[i]!.id)) list.splice(i, 1);
        }
      }
    } catch (err) {
      parsed = null;
      logger.warn("Client intake: generation failed", { err, caseId });
    }

    if (!parsed) {
      // Nothing usable this run — keep whatever was there before rather than overwriting it with
      // less. The read side (get) reports FAILED when the fingerprint still doesn't match.
      throw new HttpError("The intake summary couldn't be generated this time", 502, "INTAKE_GENERATION_FAILED");
    }

    if (suggestion && (parsed.suggestedTitle || parsed.suggestedAreas.length)) {
      if (!await sourceStillMatches()) return;
      const applied = await ClientIntakeSvc.applySuggestion(suggestion.workspace, userId, caseId, parsed.suggestedTitle, parsed.suggestedAreas);
      // The title and areas are part of what the intake is built from: read the case again so the
      // result is saved as current (READY, not STALE) and its type of action shows the new areas.
      const updated = applied ? await ClientIntakeRepo.findCaseForIntake(caseId) : null;
      if (updated && parsed.suggestedTitle && titleAlsoIn && updated.caseName === parsed.suggestedTitle) {
        const other = parsed.suggestedTitleAlso;
        await ClientCaseRepo.saveTitleTranslations(caseId, { source: parsed.suggestedTitle, [outputLanguage]: parsed.suggestedTitle,
          ...(other && fitsOutputLanguage(other, titleAlsoIn) && { [titleAlsoIn]: other }) });
      }
      if (updated) {
        source = { ...source, caseName: updated.caseName, caseAreas: updated.caseAreas, clientCaseAreas: updated.clientCaseAreas };
        fingerprint = await fingerprintOf(source, latestMessageId);
        caseAreaNames = (await CaseAreaSvc.refsOf(source.caseAreas)).map((a) => a.name);
      }
    }

    // Rebuild this sourced field even when a later extraction omits it. A saved town
    // can come from the manual form, so only client-authored messages can supply its citation.
    if ((placeholder || source.jurisdiction) && !parsed.incidentTown && !source.outsideUk) {
      parsed.incidentTown = await ClientIntakeSvc.extractTown(tenantCode, userId, caseId, messages);
    }
    if (parsed.incidentTown && tenantCode !== "UK") parsed.incidentTown.ukJurisdiction = null;
    const correctionId = parsed.incidentTown?.correctionMessageId;
    const correction = correctionId ? messages.find((m) => m.id === correctionId) : undefined;
    if (parsed.incidentTown && (correction || (!source.outsideUk && (!source.jurisdiction || (tenantCode === "UK" && !source.ukJurisdiction))))) {
      if (!await sourceStillMatches()) return;
      try {
        const ClientCaseSvc = (await import("./client-case.service")).default;
        const workspace = suggestion?.workspace ?? await ClientCaseSvc.workspaceFor(userId, "");
        const row = await ClientCaseSvc.load(workspace, caseId);
        const incident = parsed.incidentTown;
        const citedTimes = messages.filter(m => incident.sources.some(s => s.kind === "CLIENT" && s.messageId === m.id));
        if (await ClientIntakeSvc.storeStoryPlace(workspace, userId, row, incident, correction?.at, correction?.at ?? citedTimes.at(-1)?.at) === "saved") {
          source.jurisdiction = row.jurisdiction;
          source.ukJurisdiction = row.ukJurisdiction;
          source.outsideUk = row.outsideUk;
          source.lawyerReadiness = null;
        }
      } catch (err) {
        logger.warn("Client intake: could not fill the case location from the story", { err, caseId });
      }
    }
    // #928: the region the client gave, when the case has none yet: Scotland for a form case placed
    // in Glasgow, or for a client who answered "Scotland"; a province off the UK site.
    const statedRegion = tenantCode === "UK"
      ? (!source.ukJurisdiction && !source.outsideUk ? ukPlaceChipOf(source.jurisdiction ?? "") ?? answeredUkRegion(messages) : null)
      : (!source.region && parsed.incidentTown?.region && (!source.jurisdiction || source.jurisdiction.toLowerCase() === parsed.incidentTown.text.toLowerCase()) ? parsed.incidentTown.region : null);
    if (statedRegion) {
      if (!await sourceStillMatches()) return;
      try {
        const ClientCaseSvc = (await import("./client-case.service")).default;
        const workspace = suggestion?.workspace ?? await ClientCaseSvc.workspaceFor(userId, "");
        const row = await ClientCaseSvc.load(workspace, caseId);
        if (await ClientCaseRepo.fillStoryRegion(row, workspace.id, tenantCode === "UK" ? { ukJurisdiction: statedRegion } : { region: statedRegion })) {
          if (tenantCode === "UK") source.ukJurisdiction = statedRegion;
          else source.region = statedRegion;
          source.lawyerReadiness = null;
          // Saved with this run's result, rather than read again for the region alone.
          fingerprint = await fingerprintOf(source, latestMessageId);
        }
      } catch (err) {
        logger.warn("Client intake: could not fill the case region from the story", { err, caseId });
      }
    }
    const people = checkedPeople(withoutUnnamedTwins(mergeCaseParticipants([
      ...caseDetailsPeople(source.parties, parsed.people).map((p) => ({
        id: crypto.createHash("sha1").update(`caseDetailsPerson:${p.name.toLowerCase()}`).digest("hex").slice(0, 16),
        name: p.name,
        role: p.role,
        text: p.role,
        sources: [{ kind: "CASE_DETAILS" as const, messageId: null, documentId: null, documentName: null, page: null }],
      })),
      ...parsed.people,
    ])), { messages, notes: source.notes, accountName: source.organization?.members?.[0]?.user?.name ?? null, language: outputLanguage });

    const intake: CaseIntake = {
      generatedAt: new Date().toISOString(),
      storyLanguage: outputLanguage,
      status: "READY",
      sourceValidationVersion: INTAKE_SOURCE_VALIDATION_VERSION,
      updates: { allowed: true, leftToday: CLIENT_INTAKE_DAILY_CAP },
      summary: sourcedOverview(parsed, messages),
      people,
      timeline: parsed.timeline,
      facts: parsed.facts,
      goals: parsed.goals,
      concerns: parsed.concerns,
      questionsForLawyer: parsed.questionsForLawyer,
      deadlines: parsed.deadlines,
      missing: withoutKnownYears(parsed.missing, [...parsed.timeline, ...parsed.deadlines]),
      conflicts: parsed.conflicts,
      storySoFar: parsed.storySoFar,
      completeness: completenessOf(source.lawyerReadiness, tenantCode),
      formFields: deriveFormFields({
        people,
        timeline: parsed.timeline,
        goals: parsed.goals,
        relationship: parsed.relationship,
        roleAndTerms: parsed.roleAndTerms,
        reasonGiven: parsed.reasonGiven,
        currentStatus: parsed.currentStatus,
        typeOfAction: caseAreaNames,
        // On the UK site the venue is the part of the UK, not the town (#928).
        venue: (tenantCode === "UK" ? source.ukJurisdiction : null) ?? source.jurisdiction ?? parsed.incidentTown?.text ?? null,
      }),
    };

    if (parsed.incidentTown !== undefined) intake.formFields.incidentTown = parsed.incidentTown;
    if (await sourceStillMatches()) {
      await ClientIntakeRepo.saveResult(caseId, { data: intake, fingerprint, messageDigests, misheardNames, lastCorrectionMessageId: corrections.at(-1)?.messageId,
        summaryDocumentIds: source.documents.map(d => d.id) }, prior, source.documents, owner);
    }
  }

  /** What a story case's suggestion needs: the client's workspace (for its site and for the case
   * update) and the site's switched-on areas besides "Other", which is what the case already has.
   * Null when they can't be read: the run then goes ahead without suggesting anything. */
  private static async suggestionContext(userId: string): Promise<{ workspace: ClientWorkspace; areas: CaseAreaRef[] } | null> {
    try {
      // Imported here: client-case.service imports this service.
      const ClientCaseSvc = (await import("./client-case.service")).default;
      // The workspace exists already (the case is in it), so the name for making one is never used.
      const workspace = await ClientCaseSvc.workspaceFor(userId, "");
      const areas = (await CaseAreaSvc.listActive(workspace.tenantCode)).filter((a) => a.code !== OTHER_CASE_AREA);
      return areas.length ? { workspace, areas } : null;
    } catch (err) {
      logger.warn("Client intake: no case-area suggestion this run", { err, userId });
      return null;
    }
  }

  /** Puts the suggested title and areas on a story case, without starting another intake run
   * (this one saves its result right after). True when the case changed. A refusal (a lawyer
   * already holds the request, an area switched off meanwhile) only means the case keeps its
   * placeholders; the intake is saved all the same. */
  private static async applySuggestion(workspace: ClientWorkspace, userId: string, caseId: string, title: string | null, areas: string[]): Promise<boolean> {
    try {
      const ClientCaseSvc = (await import("./client-case.service")).default;
      await ClientCaseSvc.update(
        workspace,
        userId,
        caseId,
        { ...(title ? { title } : {}), ...(areas.length ? { areas } : {}) },
        { refreshIntake: false },
      );
      logger.info("Client intake: story case details suggested", { caseId, title: !!title, areas });
      return true;
    } catch (err) {
      logger.warn("Client intake: couldn't apply the suggested case details", { err, caseId });
      return false;
    }
  }

  /** The read side (GET .../intake). Never writes, and starts nothing unless `openedBy` is set. */
  /** `openedBy` is set when the file goes to the client's app: it comes in the app's language on KR, and
   * may start the one re-read an old file needs. */
  static async get(workspace: ClientWorkspace, caseId: string, openedBy?: string): Promise<CaseIntake> {
    return (await ClientIntakeSvc.getWithSource(workspace, caseId, false, openedBy)).intake;
  }

  /**
   * The client's own version of the case summary (B2), which they see from now on in place of the
   * AI's; null or empty goes back to the AI's. The AI's stays as it is, and keeps being rewritten
   * by each reading, so the lawyer can compare the two. Returns the intake.
   */
  static async setClientSummary(workspace: ClientWorkspace, userId: string, caseId: string, summary: string | null): Promise<CaseIntake> {
    await ClientIntakeSvc.assertOwned(workspace, caseId);
    await assertCaseFilingReviewed(caseId);
    const text = summary?.trim() ? maskResidentNumbers(summary.trim(), workspace.tenantCode) : null;
    await ClientIntakeRepo.saveClientSummary(caseId, text && sealClientSummary(text));
    return ClientIntakeSvc.get(workspace, caseId, userId);
  }

  /** The file and the case fields used to check its revision travel together to exports. */
  static async getWithSource(workspace: ClientWorkspace, caseId: string, includeFiles = false, openedBy?: string) {
    await ClientIntakeSvc.assertOwned(workspace, caseId);
    await assertCaseFilingReviewed(caseId);
    const source = await ClientIntakeRepo.findCaseForIntake(caseId, includeFiles, workspace.id);
    if (!source) throw new HttpError("Case not found", 404);
    const [stored, job] = await Promise.all([
      ClientIntakeRepo.find(caseId, undefined, source),
      AiGenerationJobRepo.findBySubjectAndKind(caseId, "clientIntake"),
    ]);

    const liveJob = job?.status === "IN_PROGRESS" && !isJobStale(job) ? job : null;
    const data = (stored?.data as unknown as CaseIntake | null) ?? null;
    const { messages, latestMessageId, messageDigests } = await ClientIntakeSvc.conversationOf(source);
    const assessment = completenessOf(source.lawyerReadiness, workspace.tenantCode, [latestMessageId, messages.at(-1)?.id]);
    const currentFp = await fingerprintOf(source, latestMessageId);
    const documents = source.documents;
    const { inventoryChanged, readAgain, stale: snapshotStale } = snapshotState(stored, documents, currentFp, source.notes);
    const stale = !!stored?.needsValidation || snapshotStale || (!!data && messagesChanged(stored?.messageDigests, messageDigests));
    // Nothing else may happen on an old case for a long time, so opening it starts the one re-read.
    // Reported as running so the page follows the run and shows the re-read file when it lands.
    const rereading = readAgain && !!openedBy && !liveJob && await ClientIntakeSvc.scheduleAuto(caseId, openedBy, "wording");
    const lastRunFailed = !liveJob && !!job && (job.status === "FAILED" || job.status === "IN_PROGRESS");
    // A KR case is never capped, so it always has the full day's count left.
    const unlimited = clientAiUnlimited(workspace.tenantCode);
    const leftToday = unlimited ? CLIENT_INTAKE_DAILY_CAP : Math.max(0, CLIENT_INTAKE_DAILY_CAP - ClientIntakeRepo.usedToday(stored));
    // Said here so the app can say why before the client presses Update, which beginQueued refuses
    // past the budget, and scheduleAuto skips without telling anyone (client#443).
    const budgetReached = !unlimited && await LlmUsageRepo.sumCostUsd(caseId) >= CLIENT_INTAKE_AI_BUDGET_USD;
    const updates = { allowed: !liveJob, leftToday, budgetReached };

    const status: CaseIntake["status"] = liveJob || rereading ? "RUNNING" : stale ? (lastRunFailed ? "FAILED" : "STALE") : data ? "READY" : lastRunFailed ? "FAILED" : "EMPTY";

    const writtenIn = (file: CaseIntake) => file.storyLanguage ?? languageOf(messages.find(m => m.role === "user")?.text || formNoteText(source.notes) || file.summary || "", workspace.tenantCode);
    const basicsOf = (file: CaseIntake) => assessedBasics(caseBasics(source, file, workspace.tenantCode), file.completeness?.criteria);
    const currentFile = (file: CaseIntake, basics = basicsOf(file)): CaseIntake => {
      const superseded = !file.summary && openPlan(source.clientQuestions?.plan ?? null)?.turns?.some(t => t.messageId && t.edits?.length);
      if (!documents.length && !inventoryChanged && !superseded) return { ...file, basics };
      const language = writtenIn(file);
      const paragraph = file.summary && !inventoryChanged ? file.summary : provisionalSummary(file, language);
      const count = documents.length;
      const attached = !count && !inventoryChanged ? null
        : language === "ko" ? `첨부된 파일은 ${count}개입니다.`
        : language === "tl" ? `May ${count} naka-attach na file.`
        : `${count} ${count === 1 ? "file" : "files"} attached.`;
      const ended = paragraph && attached && !/[.!?。！？]["'”’)]*$/u.test(paragraph) ? paragraph + "." : paragraph;
      return { ...file, basics, summary: [ended, attached].filter(Boolean).join(" ") || null };
    };
    const withBasics = async (file: CaseIntake) => {
      const written = writtenIn(file);
      // Before the first reading there is only what the client entered on the form.
      // The client's own summary, when they wrote one (B2), shows in place of the AI's.
      if (!openedBy || !data) return { source, stored, file, written, intake: withClientSummary(currentFile(file), stored) };
      const { file: shown, translation } = await ClientIntakeTranslationSvc.forApp(workspace, openedBy, file, written, source, stored?.translations, !!liveJob || rereading);
      return { source, stored, file, written, intake: withClientSummary({ ...currentFile(shown, basicsOf(file)), ...(translation && { translation }) }, stored) };
    };
    if (!data) {
      // No AI run yet, but parties/typeOfAction/venue are the case-creation form's own data, so
      // they're real here too — only witnesses/timeline/clientGoals (AI-extracted) are empty.
      const caseAreaNames = (await CaseAreaSvc.refsOf(source.caseAreas)).map((a) => a.name);
      const people = caseDetailsPeople(source.parties).map((p) => ({ id: "", name: p.name, role: p.role, text: p.role, sources: [] }));
      return withBasics(applyFactEdits({
        generatedAt: stored?.generatedAt?.toISOString() ?? null,
        sourceValidationVersion: INTAKE_SOURCE_VALIDATION_VERSION,
        status,
        updates,
        summary: null,
        people,
        timeline: [],
        facts: [],
        goals: [],
        concerns: [],
        questionsForLawyer: [],
        deadlines: [],
        missing: [],
        conflicts: [],
        storySoFar: [],
        completeness: assessment,
        formFields: deriveFormFields({
          people,
          timeline: [],
          goals: [],
          relationship: [],
          roleAndTerms: [],
          reasonGiven: [],
          typeOfAction: caseAreaNames,
          venue: source.jurisdiction ?? (workspace.tenantCode === "UK" ? source.ukJurisdiction : null),
        }),
      }, openPlan(source.clientQuestions?.plan ?? null)?.turns ?? [], undefined, source.caseName));
    }

    const people = withOneFormSource(mergeCaseParticipants(data.people ?? []));
    return withBasics({
      ...data,
      people,
      // An intake saved before story lines existed has none; the next run adds them.
      storySoFar: data.storySoFar ?? [],
      // Backward-compatible: an intake persisted before formFields existed, or before
      // relationship/roleAndTerms/reasonGiven were added to it, has no usable shape in its stored
      // JSON — this falls back to an all-missing shell rather than undefined fields, and self-heals
      // on the next regeneration (any chat reply, document going READY, or case-details edit).
      formFields:
        data.formFields && "relationship" in data.formFields
          ? { ...data.formFields, parties: partiesOf(withOneFormSource(mergeCaseParticipants(data.formFields.parties ?? []))), witnesses: withOneFormSource(mergeCaseParticipants(data.formFields.witnesses ?? [])),
              ...(data.formFields.opponents && { opponents: withOneFormSource(data.formFields.opponents) }) }
          : deriveFormFields({ people, timeline: data.timeline, goals: data.goals, relationship: [], roleAndTerms: [], reasonGiven: [], typeOfAction: [], venue: null }),
      status,
      updates,
      completeness: assessment,
    });
  }

  /** The compact JSON handed to chat-wonder's intake persona as `intake_context` (behind
   * CLIENT_INTAKE_PERSONA, see docs/plans/intake-persona-contract.md): the current intake's
   * still-open questions, so the interviewer can ask the next useful thing instead of repeating
   * itself. caseId-scoped only, like generateInner — callers (ChatSvc) have already established
   * this is a client-workspace case before reaching here. Never throws: a failure just means the
   * turn goes out with no hint. */
  static async promptContext(caseId: string): Promise<string | undefined> {
    try {
      const [stored, source] = await Promise.all([ClientIntakeRepo.find(caseId), ClientIntakeRepo.findCaseForIntake(caseId)]);
      if (!source) return undefined;
      const data = (stored?.data as unknown as CaseIntake | null) ?? null;
      return JSON.stringify({
        caseDetails: {
          title: source.caseName,
          caseAreas: (await CaseAreaSvc.refsOf(source.caseAreas)).map((a) => a.name),
          ukJurisdiction: source.ukJurisdiction,
          outsideUk: source.outsideUk,
          where: source.jurisdiction,
          side: source.clientSide,
        },
        missing: data?.missing.map((m) => ({ question: m.question, why: m.why })) ?? [],
        conflicts: data?.conflicts.map((c) => ({ description: c.description })) ?? [],
        questionsForLawyer: data?.questionsForLawyer.map((q) => ({ text: q.text })) ?? [],
        unmetReadinessCriteria: completenessOf(source.lawyerReadiness, source.organization?.tenant?.code)?.criteria.filter((c) => !c.met).map((c) => c.key) ?? [],
      });
    } catch (err) {
      logger.warn("Client intake: prompt context unavailable", { err, caseId });
      return undefined;
    }
  }

  /** Older intake summaries can mention the town in prose without having a sourced town field.
   * Read the client's messages with the same extraction rule when they reopen Questions. */
  static async readStoryTown(workspace: ClientWorkspace, userId: string, caseId: string, turn?: { question: string; text: string }): Promise<IntakeFormFields["incidentTown"]> {
    const messages: IntakeMessageInput[] = turn ? [
      { id: "question", role: "ai", text: turn.question, at: new Date() },
      { id: "answer", role: "user", text: turn.text, at: new Date() },
    ] : (await ClientIntakeSvc.conversationOf({ id: caseId })).messages;
    return ClientIntakeSvc.extractTown(workspace.tenantCode, userId, caseId, messages);
  }

  private static async extractTown(tenantCode: ClientWorkspace["tenantCode"], userId: string, caseId: string, messages: IntakeMessageInput[]) {
    if (!messages.some((m) => m.role === "user")) return null;
    const story = messages.map((m, i) => `M${i + 1} (${m.role}): ${m.text}`).join("\n");
    try {
      const prompt = `[intake file] Extract the location of the client's dispute from the conversation below. Apply the latest explicit correction. ${incidentTownInstruction(tenantCode === "UK")}\nReturn only a JSON object with the incidentTown field.\n${story}`;
      const reply = await callChatWonderRest(prompt, await getChatWonderSessionId(), undefined, tenantCode,
        { audience: "clients", usage: { feature: "clientQuestionsCheck", userId, caseId } });
      const raw = String(reply.response ?? reply.intermediate_response ?? "");
      const field = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)).incidentTown;
      if (field !== undefined) return parseIncidentTown(field, messages);
    } catch {
      logger.warn("Client questions: could not read the incident location from the earlier story", { caseId });
    }
    return undefined;
  }

  private static async storePartyCorrections(workspace: ClientWorkspace, userId: string, caseId: string, changes: PartyRoleCorrection[]) {
    const ClientCaseSvc = (await import("./client-case.service")).default;
    const row = await ClientCaseSvc.load(workspace, caseId);
    const corrections = changes.flatMap(change => {
      if (row.clientPartiesUpdatedAt && change.at < row.clientPartiesUpdatedAt) return [];
      const matches = row.parties.filter(p => p.name.toLowerCase() === change.name.toLowerCase());
      if (matches.length > 1 || matches[0]?.designation === change.designation) return [];
      if (!matches.length && change.designation !== "Opposing party") return [];
      return [{ ...change, id: matches[0]?.id }];
    });
    if (!corrections.length) return false;
    const others = row.parties.map(p => ({ name: p.name, role: corrections.find(c => c.id === p.id)?.designation ?? p.designation }));
    others.push(...corrections.filter(c => !c.id).map(c => ({ name: c.name, role: c.designation })));
    await CaseAccess.assertCanEdit(caseId, userId);
    await ClientCaseSvc.prepareChanges(workspace, caseId, { others });
    const at = new Date(Math.max(...corrections.map(c => c.at.getTime())));
    return ClientCaseRepo.correctPartyRoles(row, workspace.id, corrections, at);
  }

  /** Fill missing fields, or accept an explicit correction newer than the last location edit. */
  static async storeStoryPlace(workspace: ClientWorkspace, userId: string, row: ClientCaseRow, incident: NonNullable<IntakeFormFields["incidentTown"]>, correctedAt?: Date, sourceAt = correctedAt): Promise<"known" | "saved" | "changed"> {
    if (sourceAt && row.clientLocationUpdatedAt && sourceAt < row.clientLocationUpdatedAt) return "known";
    const replacing = !!correctedAt;
    if (!incident.sources.some((s) => s.kind === "CLIENT" && s.messageId)) return "known";
    const sameTown = row.jurisdiction?.toLowerCase() === incident.text.toLowerCase();
    if (!replacing && (row.outsideUk || (row.jurisdiction && !sameTown))) return "known";
    const uk = workspace.tenantCode === "UK";
    if (row.outsideUk && uk && !incident.ukJurisdiction) return "known";
    const townRegion = ukPlaceChipOf(incident.text);
    const inferredRegion = incident.ukJurisdiction ?? townRegion;
    if (!replacing && uk && row.ukJurisdiction && inferredRegion && row.ukJurisdiction !== inferredRegion) return "known";
    const region = uk ? inferredRegion ?? (replacing && !sameTown ? null : row.ukJurisdiction) : null;
    // Off the UK site, the province the client gave is kept apart from the town (#928).
    const clientRegion = uk ? undefined : incident.region ?? (replacing && !sameTown ? null : row.region);
    // "Scotland" alone is the part of the UK, not a town: the town stays as it is.
    const town = uk && UK_REGION_ONLY.test(incident.text.trim()) ? row.jurisdiction : incident.text;
    const sameAsBefore = town === row.jurisdiction || (!!town && town.toLowerCase() === row.jurisdiction?.toLowerCase());
    if (sameAsBefore && !row.outsideUk && row.ukJurisdiction === region && (uk || row.region === clientRegion)) return "known";
    const ClientCaseSvc = (await import("./client-case.service")).default;
    await CaseAccess.assertCanEdit(row.id, userId);
    await ClientCaseSvc.prepareChanges(workspace, row.id, { ...(town && { where: town }), ...(uk && { ukJurisdiction: region, outsideUk: false }) });
    if (!town) {
      if (!region || !await ClientCaseRepo.fillStoryRegion(row, workspace.id, { ukJurisdiction: region }, sourceAt)) return "changed";
    } else if (!await ClientCaseRepo.fillStoryPlace(row, workspace.id, town, region, sourceAt, clientRegion)) return "changed";
    row.jurisdiction = town;
    row.ukJurisdiction = region;
    if (clientRegion !== undefined) row.region = clientRegion;
    row.outsideUk = false;
    if (sourceAt) row.clientLocationUpdatedAt = sourceAt;
    return "saved";
  }

  private static async conversationOf(source: Pick<ClientIntakeCaseSource, "id">) {
    const rows = (await IntakeChatRepo.listByCase(source.id)).filter((m) => m.role === "user" || m.role === "assistant");
    // The client's first message is where they tell what happened (a whole story, on the story-first
    // way in), so it's read in full; later turns are answers and are cut to MAX_MESSAGE_CHARS.
    const offered = new Set<string>();
    const evidenceRows = rows.flatMap(row => {
      if (row.role === "assistant") {
        for (const suggestion of row.suggestions ?? []) offered.add(suggestion);
        return [row];
      }
      // A tapped gap choice ("I don't know") is an answer to a question, not part of the story.
      if (isGapChoice(row.content.trim())) return [];
      const content = withoutSuggestedReplies(row.content, offered);
      // Keep the original conversation and digests intact. Only client-authored passages can substantiate extracted facts.
      return content ? [{ ...row, content }] : [];
    });
    const recent = evidenceRows.slice(-MAX_MESSAGES);
    const first = evidenceRows.find(row => row.role === "user");
    const firstId = first?.id;
    if (first && !recent.some((row) => row.id === first.id)) recent[0] = first;
    const messages = recent.map((m): IntakeMessageInput => ({
      id: m.id,
      role: m.role === "user" ? "user" : "ai",
      text: m.content.slice(0, m.id === firstId ? CLIENT_STORY_MAX_LENGTH : MAX_MESSAGE_CHARS),
      at: m.createdAt,
    }));
    // The assistant's acknowledgement does not change the facts in the opening account.
    const userMessages = rows.filter(message => message.role === "user");
    const messageDigests: Record<string, string> = Object.fromEntries(userMessages.map(m => [m.id, crypto.createHash("sha256").update(m.content).digest("hex")]));
    return { messages, latestMessageId: userMessages.at(-1)?.id ?? null, messageDigests };
  }
}

/** A UK place answer that names only the part of the UK, with no town. */
const UK_REGION_ONLY = /^(?:in\s+)?(?:scotland|england|wales|england and wales|northern ireland)$/iu;

/** Compose a short account from the current structured fields while the generated prose is out of date.
 * Use the client's account and case details; old document-only claims can refer to a file since removed. */
function provisionalSummary(file: CaseIntake, language: NonNullable<CaseIntake["storyLanguage"]>): string {
  const fromAccount = (item: IntakeItem) => item.sources.some(s => s.kind === "CLIENT" || s.kind === "CASE_DETAILS");
  const fields = file.formFields;
  const opponents = fields.opponents?.filter(fromAccount).map(p => p.name).join(", ");
  const label = language === "ko" ? "상대방" : language === "tl" ? "Kabilang panig" : "Other side";
  const statements = [fields.roleAndTerms, fields.relationship, fields.currentStatus, file.goals]
    .flatMap(items => (items ?? []).filter(fromAccount).map(item => item.text.trim())).filter(Boolean);
  if (opponents) statements.unshift(`${label}: ${opponents}`);
  return [...new Set(statements)].slice(0, 4).map(text => /[.!?。！？]$/u.test(text) ? text : text + ".").join(" ");
}

/** A voice placeholder can be transcribed in place, retaining its original message ID. */
function messagesChanged(previous: Record<string, string> | undefined, current: Record<string, string>): boolean {
  return !!previous && (Object.keys(previous).length !== Object.keys(current).length || Object.keys(previous).some(id => previous[id] !== current[id]));
}
function nextUtcMidnight(): Date {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d;
}

/** A day as the client sees it, UK time (client-request-brief.service.ts's ukDay, duplicated: a
 * pure one-liner, not worth a shared import across the two services). */
function ukDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** What the intake is built from, besides bookkeeping fields that change on their own
 * (Case.updatedAt moves on every message) — same idiom as briefFingerprint. Exported for
 * test/client-intake.spec.ts, which needs to compute the real value to test the skip-when-
 * unchanged path precisely rather than approximately. */
/** Whether a saved overview still matches the case. The fingerprint counts READY files only, so the
 * files the summary was written with are compared too. Older snapshots didn't record them. */
function snapshotState(stored: { data?: unknown; fingerprint?: string | null; summaryDocumentIds?: string[]; wording?: number } | null,
  documents: { id: string; ragStatus: string }[], currentFp: string, notes: string | null) {
  const data = !!stored?.data;
  const changedDocuments = stored?.summaryDocumentIds && diffDocumentIds(stored.summaryDocumentIds, documents.map(d => d.id));
  const inputsChanged = stored?.fingerprint !== currentFp;
  const inventoryChanged = changedDocuments ? !!(changedDocuments.added.length || changedDocuments.removed.length)
    : data && (inputsChanged || documents.some(d => d.ragStatus !== "READY"));
  // A file saved before facts were worded for the case file shows the client's raw words until it is read again.
  const oldWording = data && isOldWording(stored?.wording);
  return { inventoryChanged, readAgain: oldWording || (data && lacksFormNote(stored?.wording, notes)), stale: data && (inputsChanged || inventoryChanged || oldWording) };
}

export async function fingerprintOf(source: ClientIntakeCaseSource, latestMessageId: string | null): Promise<string> {
  const notes = source.documents.map(d => source.organization?.tenant.code === "KR" && d.clientNoteBy !== "CLIENT" ? "" : d.clientNote ?? "");
  const basis = JSON.stringify([
    INTAKE_SOURCE_VALIDATION_VERSION,
    source.caseName,
    source.caseAreas,
    source.ukJurisdiction,
    source.jurisdiction,
    source.clientSide,
    source.notes,
    source.parties.map(p => [p.name, p.designation, ...(p.intakeToolDraft === undefined ? [] : [p.intakeToolDraft])]),
    // Only when set, so every fingerprint from before outsideUk (#973) still matches.
    ...(source.outsideUk ? ["outsideUk"] : []),
    source.documents.filter((d) => d.ragStatus === "READY").map((d) => d.id),
    latestMessageId,
    // The client's notes on their documents, only when there are any, so every fingerprint from
    // before notes existed still matches. A sealed value changes only when its note is saved again.
    ...(notes.some(Boolean) ? [notes] : []),
    ...(source.clientCaseAreas?.length ? [source.clientCaseAreas] : []),
    ...(source.documents.length ? [source.documents.map(d => [d.id, d.name, d.ragStatus, d.extractionRevision])] : []),
    ...(openPlan(source.clientQuestions?.plan ?? null)?.turns?.filter(t => t.messageId && t.edits?.length).map(t => [t.messageId, t.edits]) ?? []),
  ]);
  return crypto.createHash("sha256").update(basis).digest("hex");
}

/** Lawyer Readiness (lawyer-readiness-jev.ts), already computed and stored on the case by
 * ClientCaseSvc.lawyerReadiness — reused here rather than asking Jev again. Null when the check
 * is off or has never run. */
function completenessOf(stored: unknown, site?: string, currentMessages?: (string | null | undefined)[]): IntakeCompleteness | null {
  const r = stored as { enabled?: boolean; ready?: boolean; basedOnMessageId?: string; checkedAt?: string | null; unavailable?: boolean; criteria?: { key: string; label: string; met: boolean }[] } | null;
  if (!isLawyerReadinessJevEnabled() || !r?.enabled || r.unavailable || r.checkedAt === null || !r.criteria?.length) return null;
  if (currentMessages && r.basedOnMessageId && !currentMessages.includes(r.basedOnMessageId)) return null;
  if (site && site !== "UK" && r.criteria.some(c => c.key === "place" && /\bUK\b/.test(c.label))) return null;
  return { ready: !!r.ready, criteria: r.criteria.map((c) => ({ key: c.key, label: c.label, met: c.met })) };
}
