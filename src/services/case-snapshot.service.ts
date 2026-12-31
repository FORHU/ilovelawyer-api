import CaseAccess from "../utils/case-access";
import CaseTimelineRepo from "../repositories/case-timeline.repository";
import CaseRiskRepo from "../repositories/case-risk.repository";
import EvidenceRepo from "../repositories/evidence.repository";
import MissingEvidenceRepo from "../repositories/missing-evidence.repository";
import CitationCheckRepo from "../repositories/citation-check.repository";
import CaseAuthorityRepo from "../repositories/case-authority.repository";
import { savedKrAuthority } from "../legal/law-source/kr/kr-authority";
import ProceduralDeadlineRepo from "../repositories/procedural-deadline.repository";
import OrganizationRepo from "../repositories/organization.repository";
import DocumentRepo from "../repositories/document.repository";
import CaseFindingRepo from "../repositories/case-finding.repository";
import CaseFindingAiSvc from "./case-finding-ai.service";
import WitnessRepo from "../repositories/witness.repository";
import DamageClaimRepo from "../repositories/damage-claim.repository";
import CaseReconstructionRepo from "../repositories/case-reconstruction.repository";
import CaseReconstructionEventsRepo from "../repositories/case-reconstruction-events.repository";
import RedTeamRepo from "../repositories/red-team.repository";
import DecisionRecordRepo from "../repositories/decision-record.repository";
import CaseTheoryRepo from "../repositories/case-theory.repository";
import AnnotationRepo from "../repositories/annotation.repository";
import CaseGraphRepo from "../repositories/case-graph.repository";
import ChatRepo from "../repositories/chat.repository";
import { sourcePromptsFor } from "../utils/source-prompt";
import LawRepo from "../repositories/law.repository";
import CaseOutlookRepo from "../repositories/case-outlook.repository";
import CaseChangeSummaryRepo from "../repositories/case-change-summary.repository";
import CaseRepo from "../repositories/case.repository";
import { formatTerminalDigest } from "../utils/terminal-chat-digest";
import { cachedForViewer } from "../utils/case-snapshot-cache";
import prisma from "../lib/prisma";
import { scoreCaseRisks } from "../utils/case-risk-score";
import { isMindMapStale } from "../utils/mind-map-staleness";
import { strategyStaleness } from "../utils/strategy-staleness";
import { diffDocumentIds, fingerprintMindMapDocuments, mindMapDocumentIds } from "../utils/ready-set-fingerprint";
import MindMapRepo from "../repositories/mind-map.repository";
import { buildCaseTrends } from "../utils/case-trends";
import { OutlookDriver } from "../utils/case-outlook-parse";
import { summarizeAuthorities } from "../utils/authority-summary";
import { computeDamagesSummary } from "../utils/damages-compute";
import { CASE_TREND_WEEKS, OUTLOOK_DISCLAIMER, OUTLOOK_HISTORY_LIMIT } from "../constants";
import type { EvidenceActor } from "./engagement-evidence.service";
import { studioOutlookEnabled } from "../utils/engagement-evidence-policy";

export default class CaseSnapshotSvc {
  private static async selectOutlook(caseId: string, actor?: EvidenceActor) {
    if (!actor || !studioOutlookEnabled(actor.tenantCode)) {
      const [outlook, history] = await Promise.all([
        CaseOutlookRepo.latest(caseId), CaseOutlookRepo.history(caseId, OUTLOOK_HISTORY_LIMIT),
      ]);
      return { outlook, history, sharedEvidence: [], hasSharedOutlooks: false };
    }
    const rows = await CaseOutlookRepo.visible(caseId, actor, OUTLOOK_HISTORY_LIMIT);
    const outlook = rows[0] ?? null;
    const sharedEvidence = outlook?.evidenceGrants.flatMap(({ grant }) => {
      const receipt = grant.shares[0];
      return receipt ? [{
        sourceId: grant.id, shareId: receipt.id, requestId: grant.requestId, filename: receipt.filename,
        contentType: receipt.contentType, sharedAt: receipt.createdAt,
      }] : [];
    }) ?? [];
    return { outlook, history: rows, sharedEvidence, hasSharedOutlooks: rows.some(row => row.sharedSourceTracked) };
  }

  /** The Terminal's panes as a case chat turn reads them (formatTerminalDigest), with `userId`'s
   * access. Empty for a client-app case, which has no Terminal. */
  static async chatDigest(caseId: string, userId: string): Promise<string> {
    if (await CaseRepo.isClientWorkspaceCase(caseId)) return "";
    await CaseAccess.loadAccessibleCase(caseId, userId);
    return cachedForViewer("digest", caseId, userId, null, async () => formatTerminalDigest(await CaseSnapshotSvc.get(caseId, userId)));
  }

  /** The Terminal's GET /snapshot: `get` through a short Redis cache (utils/case-snapshot-cache.ts).
   * Access is checked on every read; a case with outlooks shared from a client is never cached,
   * since the Terminal polls it every 5 s for the client's changes. Internal callers use `get`. */
  static async getCached(caseId: string, userId: string, evidenceActor?: EvidenceActor) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    return cachedForViewer("terminal", caseId, userId, evidenceActor ?? null,
      () => CaseSnapshotSvc.get(caseId, userId, evidenceActor),
      (snapshot) => !!(snapshot as { hasSharedOutlooks?: boolean }).hasSharedOutlooks);
  }

  static async get(caseId: string, userId: string, evidenceActor?: EvidenceActor) {
    const caseRecord = await CaseAccess.loadAccessibleCase(caseId, userId);
    // Findings generated in an older format regenerate in the background (no-op when current).
    // Run as the viewer: the creator may have left the organization or deleted their account.
    void CaseFindingAiSvc.scheduleIfOutdated({ ...caseRecord, userId });

    const [
      documents,
      timeline,
      risks,
      events,
      evidenceMatrix,
      contradictions,
      missingEvidence,
      citations,
      authorities,
      deadlines,
      procedureItems,
      accesses,
      audit,
      findings,
      witnesses,
      damages,
      reconstruction,
      reconstructionEvents,
      redTeamAssessment,
      decisions,
      theories,
      annotations,
      staleness,
      requiredConfirmations,
      latestMindMap,
      { outlook, history: outlookHistory, sharedEvidence, hasSharedOutlooks },
      caseMindMap,
      tenantCode,
      latestChangeSummary,
    ] = await Promise.all([
      DocumentRepo.listAllByCase(caseId),
      CaseTimelineRepo.list(caseId),
      CaseRiskRepo.list(caseId),
      prisma.event.findMany({ where: { caseId }, orderBy: { dateTime: "asc" } }),
      EvidenceRepo.listMatrix(caseId),
      EvidenceRepo.listContradictions(caseId),
      MissingEvidenceRepo.list(caseId),
      CitationCheckRepo.list(caseId),
      CaseAuthorityRepo.list(caseId),
      ProceduralDeadlineRepo.list(caseId),
      ProceduralDeadlineRepo.listProcedureItems(caseId),
      OrganizationRepo.listCaseAccess(caseId),
      OrganizationRepo.listAudit(caseId),
      CaseFindingRepo.list(caseId),
      WitnessRepo.list(caseId),
      DamageClaimRepo.list(caseId),
      CaseReconstructionRepo.get(caseId),
      CaseReconstructionEventsRepo.get(caseId),
      RedTeamRepo.get(caseId),
      DecisionRecordRepo.list(caseId),
      CaseTheoryRepo.list(caseId),
      AnnotationRepo.list(caseId),
      CaseGraphRepo.listStaleForCase(caseId),
      CaseAccess.requiredConfirmations(caseId),
      ChatRepo.findLatestMindMapCreatedAtForCase(caseId),
      CaseSnapshotSvc.selectOutlook(caseId, evidenceActor),
      MindMapRepo.findCaseMapMeta(caseId),
      // Only picks the damages currency here; a case with no organization falls back to PHP
      // rather than failing the whole snapshot.
      CaseAccess.resolveTenantCode(caseId).catch(() => null),
      CaseChangeSummaryRepo.latest(caseId),
    ]);

    // listAllByCase is unscoped by status (its other callers need archived documents for id
    // lookups), but archiving is a visibility flag — an ARCHIVED document must not count toward
    // the Evidence panel's totals, trends or risk score, same as the Workspace list hiding it.
    const activeDocuments = documents.filter((doc) => doc.status !== "ARCHIVED");

    const now = new Date();
    // Upcoming only. Falling back to the earliest past entry made the Case Summary show a case's
    // first fact (a tenancy's start, a contract's date) as its "next deadline", hundreds of days
    // overdue. Overdue procedural deadlines are shown from `procedure.deadlines` instead.
    const nextEvent = events.find((event) => event.dateTime >= now) ?? null;
    const nextTimeline = timeline.find((item) => item.occurredOn && item.occurredOn > now) ?? null;
    const nextDate = nextEvent ?? nextTimeline;
    const fatalRisks = risks.filter((r) => r.severity === "FATAL" && r.status === "OPEN");

    // Separate from citation validity (does the quote match the source): does the cited
    // authority itself exist? Same resolution engine Citation Map uses (resolvedLawId is
    // populated at check time by CitationCheckSvc, or lazily by CitationMapSvc.getSeed).
    // Decisions are grouped in the Terminal UI by the chat turn that produced them, not by any
    // category on the record itself (there isn't one — see DecisionRecord's schema comment).
    // sourceMessageId is the assistant reply; sourcePromptsFor finds the user prompt behind it.
    const promptByReplyId = await sourcePromptsFor(decisions.map((d) => d.sourceMessageId).filter((id): id is string => !!id));
    const decisionsWithSourcePrompt = decisions.map((decision) => ({
      ...decision,
      sourcePrompt: (decision.sourceMessageId && promptByReplyId.get(decision.sourceMessageId)) || null,
    }));

    const resolvedLawIds = tenantCode === "KR"
      ? []
      : [...citations, ...authorities].map((c) => c.resolvedLawId).filter((id): id is string => !!id);
    const resolvedLaws = await LawRepo.findManyByIds(resolvedLawIds);
    const lawById = new Map(resolvedLaws.map((law) => [law.id, law]));
    const withResolvedAuthority = <T extends { resolvedLawId: string | null; krAuthority: unknown }>(row: T) => {
      if (tenantCode === "KR") {
        const source = savedKrAuthority(row.krAuthority);
        const verified = source && source.lawId === row.resolvedLawId ? source : null;
        return {
          ...row,
          resolvedAuthority: verified ? { lawId: verified.lawId, title: verified.title, jurisUrl: verified.url } : null,
        };
      }
      const law = row.resolvedLawId ? lawById.get(row.resolvedLawId) : undefined;
      return { ...row, resolvedAuthority: law ? { lawId: law.id, title: law.title, jurisUrl: law.jurisUrl } : null };
    };
    const citationsWithAuthority = citations.map(withResolvedAuthority);
    const authoritiesWithLaw = authorities.map(withResolvedAuthority);

    return {
      case: caseRecord,
      documents: activeDocuments.map((doc) => ({
        id: doc.id,
        name: doc.name,
        ragStatus: doc.ragStatus,
        documentType: doc.documentType,
        // The Workspace document browser's "folders" are purely this field (see
        // DocumentFolderBrowser on the frontend) — exposing it here is what lets the Legal
        // Terminal's Evidence & Timeline panel group the same document list into the same
        // folders instead of one flat list, without inventing a second folder concept.
        category: doc.category,
        mimeType: doc.mimeType,
        pageCount: doc.pageCount,
        extractionMethod: doc.extractionMethod,
        language: doc.language,
        createdAt: doc.createdAt,
        isExhibit: doc.isExhibit,
      })),
      timeline,
      risks,
      dates: events.map((event) => ({
        id: event.id,
        title: event.title,
        dateTime: event.dateTime,
        type: event.type,
        source: event.dateSource ?? "calendar",
        status: event.status,
      })),
      nextDate,
      fatalRisks,
      evidence: { matrix: evidenceMatrix, contradictions },
      law: { citations: citationsWithAuthority, authorities: authoritiesWithLaw, summary: summarizeAuthorities(authorities, findings.filter((f) => f.category === "LEGAL_ISSUE")) },
      procedure: { deadlines, items: procedureItems, requiredConfirmations },
      teamAudit: { accesses, audit },
      findings,
      witnesses,
      damages,
      // Computed from `damages` on every read (utils/damages-compute.ts) — amounts, shares, the
      // exposure range and what is still provisional. The client never re-derives these.
      damagesSummary: computeDamagesSummary(damages, tenantCode),
      reconstruction,
      // The dated event chain (Events tab) — separate from `reconstruction`, which only exists once a
      // narrative has been generated. Named apart from `events`, which is the calendar.
      reconstructionEvents,
      redTeamAssessment,
      // What the documents don't establish, one row per gap — the structured replacement for
      // `reconstruction.gaps`, which is prose tied to nothing.
      missingEvidence,
      decisions: decisionsWithSourcePrompt,
      theories,
      annotations,
      staleness,
      // The Case Strategy panel's own freshness: when its plan/to-dos/dates were last generated,
      // and whether the case changed underneath it since (documents, findings, evidence…).
      // "Refresh" is POST /strategy/refresh; stale deadlines are `staleness` + recompute-stale.
      strategyPanel: strategyStaleness(audit),
      mindMap: {
        lastGeneratedAt: latestMindMap?.createdAt ?? null,
        // Expanding/undoing on the map itself writes mindMap.* audit rows — those are the map
        // changing, not the case moving on without it, so they mustn't flag it stale.
        isStale: isMindMapStale(
          latestMindMap?.createdAt ?? null,
          audit.find((a) => !a.action.startsWith("mindMap."))?.createdAt ?? null,
        ),
      },
      // The document-built case map (CaseMindMapSvc) — null until the case's first build. Stale
      // means its documents (indexed, not archived) changed since it was built: a rebuild was
      // skipped (someone had expanded it) or hasn't run yet; documentsAdded/Removed say how.
      // Expanding it never makes it stale. `retired` = every document it was built from is gone,
      // and the app hides it.
      caseMindMap: caseMindMap
        ? (() => {
            const current = mindMapDocumentIds(documents);
            // Maps built before documentIds was recorded only have the fingerprint: they can say
            // whether they're stale, not what changed.
            const known = caseMindMap.documentIds.length > 0;
            const { added, removed } = known ? diffDocumentIds(caseMindMap.documentIds, current) : { added: [], removed: [] };
            const changed = known ? added.length + removed.length > 0 : caseMindMap.readySetFingerprint !== fingerprintMindMapDocuments(documents);
            return {
              version: caseMindMap.version,
              generatedAt: caseMindMap.generatedAt,
              documentCount: caseMindMap.documentCount,
              retired: Boolean(caseMindMap.retiredAt),
              isStale: !caseMindMap.retiredAt && changed,
              documentsAdded: added.length,
              documentsRemoved: removed.length,
            };
          })()
        : null,
      // Band + confidence only — the outlook never carries a numeric probability. Null until the
      // case's first refresh after the outlook shipped (no backfill).
      outlook: outlook
        ? {
            id: outlook.id,
            band: outlook.band,
            confidence: outlook.confidence,
            rationale: outlook.rationale,
            drivers: outlook.drivers as unknown as OutlookDriver[],
            ...(sharedEvidence.length > 0 && { sharedEvidence }),
            createdAt: outlook.createdAt,
            disclaimer: OUTLOOK_DISCLAIMER,
          }
        : null,
      outlookHistory: outlookHistory.map(({ id, band, confidence, createdAt }) => ({ id, band, confidence, createdAt })),
      ...(hasSharedOutlooks && { hasSharedOutlooks }),
      // What the last analysis refresh changed, pane by pane (CaseChangeRun) — the Terminal's
      // "What changed" modal. Null until the case's first refresh after it shipped.
      latestChangeSummary,
      trends: buildCaseTrends({ risks, documents: activeDocuments, weeks: CASE_TREND_WEEKS, now }),
      riskAnalysis: scoreCaseRisks({
        risks,
        contradictions,
        documents: activeDocuments,
        citations,
        deadlines,
        matrix: evidenceMatrix,
        findings,
      }),
      lastRefreshedAt: caseRecord.lastRefreshedAt,
    };
  }
}

export type CaseSnapshotResult = Awaited<ReturnType<typeof CaseSnapshotSvc.get>>;
