import { LlmProvider, LlmUsageSource } from "@prisma/client";
import prisma from "../lib/prisma";
import { emitToUser } from "../lib/socket";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import logger from "../utils/logger";
import { parseGraphifyCallback, GRAPHIFY_USAGE_FEATURES } from "../utils/graphify-callback";
import ConsentSvc from "./consent.service";
import LlmUsageSvc from "./llm-usage.service";

/** Graphify reads only READY documents of client workspace cases (a USER's personal organization) whose
 * case isn't being deleted. Anything else answers 404, which graphify takes as "remove your copy". */
const SERVABLE_DOCUMENT = {
  ragStatus: "READY" as const,
  case: { clientPurgeAt: null, organization: { isPersonal: true, createdBy: { role: "USER" as const } } },
};

export { GRAPHIFY_USAGE_FEATURES };

export const GRAPHIFY_CASE_EVENT = "case:documents-graph-updated";

/** What ilovelawyer-graphify's worker reads back from the API (see its src/lib/api-client.ts). */
export default class GraphifyInternalSvc {
  static async document(id: string) {
    const doc = await prisma.document.findFirst({
      where: { id, ...SERVABLE_DOCUMENT },
      select: {
        id: true, caseId: true, name: true, mimeType: true, extractionRevision: true, status: true, userId: true,
        case: { select: { userId: true, organization: { select: { tenant: { select: { code: true } } } } } },
      },
    });
    if (!doc?.caseId) return null;
    // Graphify sends the text to OpenAI (gpt-5.6-luna) only while the case owner lets the AI read their case.
    const owner = doc.case?.userId ?? doc.userId;
    return {
      id: doc.id,
      caseId: doc.caseId,
      tenantCode: doc.case?.organization?.tenant.code ?? "",
      name: doc.name,
      mimeType: doc.mimeType,
      extractionRevision: doc.extractionRevision,
      status: doc.status,
      aiAllowed: await ConsentSvc.mayRunAi(owner),
      centroid: await DocumentChunkRepo.averageEmbedding(doc.id),
    };
  }

  static async chunks(id: string, after: number, limit: number) {
    const servable = await prisma.document.findFirst({ where: { id, ...SERVABLE_DOCUMENT }, select: { id: true } });
    if (!servable) return null;
    return DocumentChunkRepo.findTextPage(id, after, limit);
  }

  /** Graphify finished a change to a case's graph: tells the client's open app to fetch it again.
   * `rawBody` is already signature-checked. False for a body that isn't a graph.updated callback. */
  static async graphUpdated(rawBody: string): Promise<boolean> {
    const value = parseGraphifyCallback(rawBody);
    if (!value) return false;
    const owner = await prisma.case.findUnique({ where: { id: value.caseId }, select: { userId: true, organizationId: true } });
    if (value.usage) {
      // Graphify calls OpenAI directly (not through Chat Wonder), so these are the provider's own numbers.
      LlmUsageSvc.record({
        provider: LlmProvider.OPENAI,
        via: value.usage.batch ? "batch" : "direct",
        source: LlmUsageSource.REPORTED,
        feature: GRAPHIFY_USAGE_FEATURES[value.usage.purpose],
        model: value.usage.model,
        inputTokens: value.usage.inputTokens,
        outputTokens: value.usage.outputTokens,
        cachedInputTokens: value.usage.cachedInputTokens,
        userId: owner?.userId ?? null,
        organizationId: owner?.organizationId ?? null,
        caseId: owner ? value.caseId : null,
      });
    }
    if (owner?.userId) emitToUser(owner.userId, GRAPHIFY_CASE_EVENT, { caseId: value.caseId, documentId: value.documentId ?? null });
    else logger.info("Graphify: callback for a case with no owner", { caseId: value.caseId });
    return true;
  }
}
