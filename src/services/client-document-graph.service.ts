import Joi from "joi";
import GraphifyClient from "../lib/graphify-client";
import DocumentRepo from "../repositories/document.repository";
import HttpError from "../utils/http-error";
import { firmScope } from "../utils/workspace";
import logger from "../utils/logger";
import { documentDates, enrichConnections, enrichGraph, GRAPH_LINK_KINDS, type GraphNodeDocument } from "../utils/graphify-graph";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientTimeline from "./client-timeline.service";

const kinds = Joi.string().pattern(new RegExp(`^(${GRAPH_LINK_KINDS.join("|")})(,(${GRAPH_LINK_KINDS.join("|")}))*$`));
const graphQuery = Joi.object({ kinds, minConfidence: Joi.number().min(0).max(1) });
const localQuery = graphQuery.keys({ depth: Joi.number().integer().min(1).max(3) });
const connectionsQuery = Joi.object({ limit: Joi.number().integer().min(1).max(50) });
const hideBody = Joi.object({ hidden: Joi.boolean().required() });

function check<T>(schema: Joi.Schema, value: unknown): T {
  const { error, value: result } = schema.validate(value, { stripUnknown: true });
  if (error) throw new HttpError(error.message, 400, "INVALID_REQUEST");
  return result as T;
}

/** The client app's document graph (Obsidian-style), proxied to ilovelawyer-graphify. Client cases only. */
export default class ClientDocumentGraphSvc {
  static async caseGraph(workspace: ClientWorkspace, caseId: string, query: unknown) {
    await ClientCaseSvc.load(workspace, caseId);
    const graph = await GraphifyClient.caseGraph(caseId, check(graphQuery, query));
    const docs = await ClientDocumentGraphSvc.nodeDocuments(workspace, caseId, graph.nodes.map((n) => n.key));
    return enrichGraph(graph, docs, await ClientDocumentGraphSvc.datesOf(workspace, caseId, docs));
  }

  static async localGraph(workspace: ClientWorkspace, caseId: string, documentId: string, query: unknown) {
    await ClientDocumentGraphSvc.loadDocument(workspace, caseId, documentId);
    const graph = await GraphifyClient.localGraph(caseId, documentId, check(localQuery, query));
    const docs = await ClientDocumentGraphSvc.nodeDocuments(workspace, caseId, graph.nodes.map((n) => n.key));
    return enrichGraph(graph, docs, await ClientDocumentGraphSvc.datesOf(workspace, caseId, docs));
  }

  static async connections(workspace: ClientWorkspace, caseId: string, documentId: string, query: unknown) {
    await ClientDocumentGraphSvc.loadDocument(workspace, caseId, documentId);
    const { limit } = check<{ limit?: number }>(connectionsQuery, query);
    const result = await GraphifyClient.connections(caseId, documentId, limit);
    return enrichConnections(result, await ClientDocumentGraphSvc.nodeDocuments(workspace, caseId, result.connections.map((c) => c.document.id)));
  }

  /** "Not related": hides one link from the client's graph. Recomputing the link never unhides it. */
  static async setLinkHidden(workspace: ClientWorkspace, caseId: string, linkId: string, body: unknown) {
    await ClientCaseSvc.load(workspace, caseId);
    const { hidden } = check<{ hidden: boolean }>(hideBody, body);
    return GraphifyClient.setLinkHidden(caseId, linkId, hidden);
  }

  private static async loadDocument(workspace: ClientWorkspace, caseId: string, documentId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const doc = await DocumentRepo.findOneForCase(documentId, caseId, firmScope(workspace.id));
    if (!doc) throw new HttpError("Document not found", 404);
  }

  /** The day each document is about, from the case timeline. A timeline that can't be read only costs the
   * graph its "By date" by content: the documents then group by upload day, and the graph still shows. */
  private static async datesOf(workspace: ClientWorkspace, caseId: string, docs: GraphNodeDocument[]) {
    if (!docs.length) return new Map<string, string>();
    try {
      return documentDates(await ClientTimeline.list(workspace, caseId), docs);
    } catch (err) {
      logger.warn("Client document graph: timeline unavailable, documents keep their upload dates", { err: (err as Error).message, caseId });
      return new Map<string, string>();
    }
  }

  private static nodeDocuments(workspace: ClientWorkspace, caseId: string, ids: string[]) {
    return DocumentRepo.findGraphNodes(ids, caseId, firmScope(workspace.id));
  }
}
