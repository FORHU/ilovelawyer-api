import { assertCaseRefreshCurrent } from "./case-refresh-write";
import CaseChangeRun from "./case-change-run.service";
import { audioOverviewDelta } from "../utils/case-change-delta";
import CaseAccess from "../utils/case-access";
import CaseRepo from "../repositories/case.repository";
import CaseFindingRepo from "../repositories/case-finding.repository";
import ChatRepo from "../repositories/chat.repository";
import DocumentChunkSvc from "./document-chunk.service";
import CaseMindMapSvc from "./case-mind-map.service";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import AudioOverviewQueue from "../queues/audio-overview.queue";
import { audioOverviewView } from "./audio-overview-history.service";
import { getChatWonderSessionId, streamChatWonderMessage } from "../utils/chatWonder";
import { newTraceRun } from "./trace-collector.service";
import { resolveAudioOverviewLanguage, voicePairForCase } from "../utils/audio-overview-voices";
import { checkAudioOverviewTurns, isAudioOverviewJevEnabled } from "../utils/audio-overview-jev";
import { AUDIO_OVERVIEW_WAIT_MS } from "../constants/chatWonder.constants";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import type { AudioOverviewLanguage } from "@prisma/client";
import type { TenantCode } from "../types/tenant-code";

/** What the case analysis asks Chat Wonder for. The same words as the app's AUTO_AUDIO_OVERVIEW_PROMPT
 * (lib/chat/auto-prompts.ts): Chat Wonder writes a two-host script whenever a turn mentions an
 * "audio overview", so the server can ask for one with no chat message behind it. */
export const AUDIO_OVERVIEW_PROMPT = "Please generate an audio overview discussing this case.";

/**
 * The case's Audio Overview as the case analysis keeps it: a case-owned MessageAudioOverview row
 * (no chat message), written in the analysis's last wave and then recorded by AudioOverviewQueue.
 * Overviews asked for in chat or Studio still live on their message (ChatSvc); the Terminal pane
 * shows whichever is newest (latest).
 */
export default class AudioOverviewSvc {
  /** The analysis refresh's Audio Overview step (CaseRefreshSvc, wave 3), under the same
   * "audioOverviewScript" lock a chat request holds, so a lawyer's own request already running is
   * a 409 and the step is skipped. A case with no findings yet is skipped quietly. The recording
   * is queued, not awaited: the refresh ends while Polly records, and the pane shows that. */
  static async generateForCase(caseId: string, userId: string): Promise<{ skipped: boolean; id?: string }> {
    if ((await CaseFindingRepo.list(caseId)).length === 0) return { skipped: true };
    const id = await AiGenerationLockSvc.run(caseId, "audioOverviewScript", () => AudioOverviewSvc.writeScript(caseId, userId));
    if (!id) return { skipped: true };
    await AudioOverviewQueue.enqueueRecording(id);
    return { skipped: false, id };
  }

  /** The Audio Overview pane's own Regenerate: claims the "audioOverviewScript" lock before the
   * job is queued (409 if a chat request or the analysis is writing one). Refused while the case
   * analysis runs, and for a case with no findings yet. */
  static async beginQueued(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    await AiGenerationLockSvc.assertAnalysisIdle(caseId);
    if ((await CaseFindingRepo.list(caseId)).length === 0) {
      throw new HttpError("This case has no findings yet — add documents so the analysis can run first", 422);
    }
    await AiGenerationLockSvc.begin(caseId, "audioOverviewScript");
  }

  /** Run by AiGenerationQueue's worker after beginQueued claimed the lock: write the script, then
   * queue its recording. */
  static async runQueued(caseId: string, userId: string): Promise<void> {
    // The "What changed" modal then says a new overview is ready (CaseChangeRun).
    const id = await AiGenerationLockSvc.finishWith(caseId, "audioOverviewScript", () =>
      CaseChangeRun.regenerate(
        caseId,
        userId,
        "audioOverview",
        async () => null,
        () => AudioOverviewSvc.writeScript(caseId, userId),
        (_before, _after, written) => audioOverviewDelta(written),
      ),
    );
    if (id) await AudioOverviewQueue.enqueueRecording(id);
  }

  /** The case's newest overview, from either owner, or null when it has none. */
  static async latest(caseId: string, userId: string, tenantCode?: TenantCode) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const row = await ChatRepo.findLatestAudioOverviewForCase(caseId);
    if (!row) return null;
    return {
      ...audioOverviewView(row),
      ...(tenantCode === "KR" && {
        scriptStatus: "READY" as const,
        recordingStatus: row.audioStatus ?? ("NOT_REQUESTED" as const),
        ...(row.audioStatus === "FAILED" && { recordingErrorCode: "AUDIO_OVERVIEW_RECORDING_FAILED" as const }),
      }),
    };
  }

  static async setLanguage(caseId: string, userId: string, preference: AudioOverviewLanguage | null) {
    await CaseAccess.assertCanEdit(caseId, userId);
    if (await CaseAccess.resolveTenantCode(caseId) !== "KR") {
      throw new HttpError("Audio Overview language preferences are available for Korean cases", 404);
    }
    return CaseRepo.updateAudioOverviewLanguage(caseId, preference);
  }

  /** The Terminal pane's "Retry recording", offered only after a recording failed — the one
   * manual action left on a pane the analysis otherwise owns. */
  static async retryRecording(caseId: string, overviewId: string, userId: string) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const row = await ChatRepo.findCaseAudioOverview(caseId, overviewId);
    if (!row) throw new HttpError("Audio Overview not found", 404);
    if (row.audioStatus === "IN_PROGRESS") throw new HttpError("This Audio Overview is already being recorded", 409);
    if (row.audioStatus === "COMPLETED") throw new HttpError("This Audio Overview is already recorded", 409);
    if (!(await AudioOverviewQueue.enqueueRecording(row.id))) {
      throw new HttpError("This Audio Overview is already being recorded or has completed", 409);
    }
    return { status: "IN_PROGRESS" as const };
  }

  /** Asks Chat Wonder for the script with the case's ranked document excerpts and its current
   * analysis (findings, timeline, to-dos — CaseMindMapSvc.buildChatContext) as context, so the
   * hosts discuss what this run just wrote. Returns the new row's id, or null when the case has no
   * indexed text to ground on. */
  private static async writeScript(caseId: string, userId: string): Promise<string | null> {
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const grounding = await DocumentChunkSvc.relevantChunksForCase(caseId, AUDIO_OVERVIEW_PROMPT);
    if (!grounding.caseDocumentIds.length) return null;

    const [excerpts, analysis, caseLanguage, preference] = await Promise.all([
      DocumentChunkSvc.formatGroundingContext(grounding, 12_000, { caseId }),
      // Best-effort, like chat's map context: without it the script is still written, from the
      // documents alone.
      CaseMindMapSvc.buildChatContext(caseId).catch((err) => {
        logger.warn("Audio Overview: case analysis context unavailable, writing from the documents alone", { err, caseId });
        return "";
      }),
      CaseRepo.findLanguage(caseId),
      tenantCode === "KR" ? CaseRepo.findAudioOverviewLanguage(caseId) : undefined,
    ]);
    const scriptLanguage = resolveAudioOverviewLanguage(tenantCode, preference?.audioOverviewLanguage);
    const documentContext = [excerpts, analysis ? `## CASE ANALYSIS (this case's current findings, timeline and to-dos)\n${analysis}` : ""]
      .filter(Boolean)
      .join("\n\n");

    // One trace run for both attempts: a retry on a fresh session adds to the same entry in the AI Reasoning pane.
    const trace = newTraceRun("audioOverview", caseId, userId);
    const call = (sessionId: string) =>
      streamChatWonderMessage(
        sessionId,
        AUDIO_OVERVIEW_PROMPT,
        () => {},
        documentContext,
        grounding,
        caseId,
        tenantCode,
        undefined,
        undefined,
        caseLanguage?.language ?? undefined,
        // chat-wonder-v2-api's own audio-overview generation call alone measured 53-63s on
        // legal_kr turns (dev host) -- against the generic STRUCTURED_DATA_WAIT_MS (60s) shared
        // by every post-answer extra, that left little to no margin even after reordering it to
        // run first there (chat-wonder-v2-api#<fix/kr-audio-overview-ordering-and-retry>). This
        // call specifically needs the script, so give it its own wider budget instead of the
        // generic one.
        { trace, audioOverviewLanguage: scriptLanguage, structuredDataWaitMs: AUDIO_OVERVIEW_WAIT_MS },
      );
    let result: Awaited<ReturnType<typeof streamChatWonderMessage>>;
    try {
      result = await call(await getChatWonderSessionId());
    } catch {
      try {
        result = await call(await getChatWonderSessionId());
      } catch (err) {
        if (tenantCode !== "KR") throw err;
        logger.error("Audio Overview: script generation failed", { err, caseId });
        throw new HttpError("Could not generate the Audio Overview script", 502, "AUDIO_OVERVIEW_SCRIPT_FAILED");
      }
    }

    const turns = result.audioOverview;
    if (!turns?.length) throw new HttpError("Chat Wonder returned no Audio Overview script", 502, "AUDIO_OVERVIEW_SCRIPT_FAILED");

    const { hostA, hostB } = voicePairForCase(caseId, scriptLanguage);
    await assertCaseRefreshCurrent(caseId);
    const row = await ChatRepo.saveCaseAudioOverview(caseId, turns, hostA, hostB);
    logger.info("Audio Overview: script written by the case analysis", { caseId, id: row.id, turns: turns.length });

    // Jev's per-turn check, in the background like chat's: nothing waits on it.
    if (isAudioOverviewJevEnabled()) {
      void (async () => {
        const checks = await checkAudioOverviewTurns(turns, await CaseMindMapSvc.jevContext(caseId, userId));
        if (checks.length) await ChatRepo.saveAudioOverviewChecksById(row.id, checks);
      })().catch((err) => logger.warn("Audio Overview: Jev check failed", { err, caseId, id: row.id }));
    }
    return row.id;
  }
}
