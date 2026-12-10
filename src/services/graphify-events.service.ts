import { randomUUID } from "crypto";
import { GRAPHIFY_ENABLED, GRAPHIFY_EVENTS_QUEUE_URL } from "../config";
import prisma from "../lib/prisma";
import { sendMessage } from "../lib/sqs";
import CaseRepo from "../repositories/case.repository";
import logger from "../utils/logger";

export type GraphifyEvent =
  | { type: "document.ready" | "document.archived" | "document.deleted"; documentId: string; caseId: string; backfill?: boolean }
  | { type: "case.deleted"; caseId: string };

/** Builds the message ilovelawyer-graphify's worker reads (see its src/validation/event.validation.ts).
 * eventId lets the worker drop a redelivered copy; occurredAt is for logs only. */
export function graphifyMessage(event: GraphifyEvent, now = new Date()): string {
  return JSON.stringify({ ...event, eventId: randomUUID(), occurredAt: now.toISOString() });
}

/**
 * Tells ilovelawyer-graphify (the client document graph, a separate service) that a client case's
 * documents changed. Every method is fire-and-forget: it returns at once, never throws, and a lost
 * event only leaves the graph stale until the document's next change. The worker reads the document
 * back from /api/internal/graphify as it is when it handles the event, so event order doesn't matter.
 *
 * Only client workspace cases (a USER's personal organization) are sent: graphify serves the client app,
 * not lawyers. Nothing is sent unless GRAPHIFY_ENABLED is "true" and the queue URL is set.
 */
export default class GraphifyEventsSvc {
  static documentReady(documentId: string, caseId: string | null | undefined): void {
    if (caseId) GraphifyEventsSvc.publishForClientCase({ type: "document.ready", documentId, caseId });
  }

  static documentArchived(documentId: string, caseId: string | null | undefined): void {
    if (caseId) GraphifyEventsSvc.publishForClientCase({ type: "document.archived", documentId, caseId });
  }

  static documentDeleted(documentId: string, caseId: string | null | undefined): void {
    if (caseId) GraphifyEventsSvc.publishForClientCase({ type: "document.deleted", documentId, caseId });
  }

  /** Sent after the case is gone, so it can't be checked as a client case any more. Graphify ignores a
   * case it never stored, so a lawyer case here costs one no-op message. */
  static casesDeleted(caseIds: string[]): void {
    if (!GraphifyEventsSvc.enabled()) return;
    for (const caseId of caseIds) GraphifyEventsSvc.send({ type: "case.deleted", caseId });
  }

  /** A client's AI consent changed: every READY document of their client cases is sent as document.ready, so
   * graphify reads it back (the API now answers aiAllowed) and removes, or makes, its luna mentions. */
  static aiConsentChanged(userId: string): void {
    if (!GraphifyEventsSvc.enabled()) return;
    void prisma.document
      .findMany({
        where: { ragStatus: "READY", case: { userId, clientPurgeAt: null, organization: { isPersonal: true, createdBy: { role: "USER" } } } },
        select: { id: true, caseId: true },
      })
      .then((docs) => {
        for (const d of docs) if (d.caseId) GraphifyEventsSvc.send({ type: "document.ready", documentId: d.id, caseId: d.caseId });
      })
      .catch((err) => logger.warn("Graphify: couldn't list documents after a consent change", { err, userId }));
  }

  private static enabled(): boolean {
    return GRAPHIFY_ENABLED && !!GRAPHIFY_EVENTS_QUEUE_URL;
  }

  private static publishForClientCase(event: GraphifyEvent): void {
    if (!GraphifyEventsSvc.enabled()) return;
    void CaseRepo.isClientWorkspaceCase(event.caseId)
      .then((isClient) => {
        if (isClient) GraphifyEventsSvc.send(event);
      })
      .catch((err) => logger.warn("Graphify: couldn't check the case for an event", { err, caseId: event.caseId, type: event.type }));
  }

  private static send(event: GraphifyEvent): void {
    void sendMessage(GRAPHIFY_EVENTS_QUEUE_URL, graphifyMessage(event)).catch((err) =>
      logger.warn("Graphify: event not sent", { err, caseId: event.caseId, type: event.type }),
    );
  }
}
