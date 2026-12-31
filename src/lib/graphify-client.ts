import axios, { AxiosError } from "axios";
import { GRAPHIFY_API_KEY, GRAPHIFY_API_URL, GRAPHIFY_ENABLED } from "../config";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

const TIMEOUT_MS = 10_000;

export const graphifyEnabled = () => GRAPHIFY_ENABLED && !!GRAPHIFY_API_URL && !!GRAPHIFY_API_KEY;

/** graphology's serialised graph, as graphify's /v1 routes return it. */
export interface GraphifyGraph {
  options: Record<string, unknown>;
  attributes: Record<string, unknown>;
  nodes: { key: string; attributes: Record<string, unknown> }[];
  edges: { key: string; source: string; target: string; undirected?: boolean; attributes: Record<string, unknown> }[];
}

export interface GraphifyConnections {
  documentId: string;
  connections: { document: { id: string; name: string; mimeType: string | null }; strength: number; links: Record<string, unknown>[] }[];
}

export interface GraphifyMention {
  documentId: string;
  chunkIndex: number;
  page: number | null;
  quote: string;
  revision: string;
  entity: { id: string; type: string; canonicalName: string };
}

/**
 * Calls ilovelawyer-graphify's /v1 routes with the shared service key. The caller has already checked the
 * client may open the case. Graphify being off answers 404 GRAPHIFY_DISABLED; graphify unreachable or
 * failing answers 503 GRAPHIFY_UNAVAILABLE; its own 400/404 pass through.
 */
async function call<T>(method: "get" | "patch" | "post", path: string, options: { params?: Record<string, unknown>; data?: unknown; timeout?: number } = {}): Promise<T> {
  if (!graphifyEnabled()) throw new HttpError("The document graph is not available", 404, "GRAPHIFY_DISABLED");
  try {
    const res = await axios.request<T>({
      method,
      url: `${GRAPHIFY_API_URL.replace(/\/$/, "")}/v1${path}`,
      params: options.params,
      data: options.data,
      headers: { Authorization: `Bearer ${GRAPHIFY_API_KEY}` },
      timeout: options.timeout ?? TIMEOUT_MS,
    });
    return res.data;
  } catch (err) {
    const status = (err as AxiosError).response?.status;
    if (status === 404) throw new HttpError("Not found", 404);
    if (status === 400) throw new HttpError("Invalid graph request", 400, "INVALID_REQUEST");
    logger.warn("Graphify: request failed", { path, status, err: (err as Error).message });
    throw new HttpError("The document graph is unavailable right now", 503, "GRAPHIFY_UNAVAILABLE");
  }
}

const enc = encodeURIComponent;

export default class GraphifyClient {
  static evidenceMentions(caseId: string, query: string, limit: number) {
    return call<{ caseId: string; mentions: GraphifyMention[] }>(
      "post", `/cases/${enc(caseId)}/evidence-mentions`, { data: { query: query.slice(0, 2000), limit }, timeout: 1500 });
  }

  static caseGraph(caseId: string, params: { kinds?: string; minConfidence?: number }, timeout?: number) {
    return call<GraphifyGraph>("get", `/cases/${enc(caseId)}/graph`, { params, timeout });
  }

  static localGraph(caseId: string, documentId: string, params: { kinds?: string; minConfidence?: number; depth?: number }) {
    return call<GraphifyGraph>("get", `/cases/${enc(caseId)}/documents/${enc(documentId)}/local-graph`, { params });
  }

  static connections(caseId: string, documentId: string, limit?: number) {
    return call<GraphifyConnections>("get", `/cases/${enc(caseId)}/documents/${enc(documentId)}/connections`, { params: { limit } });
  }

  static setLinkHidden(caseId: string, edgeId: string, hidden: boolean) {
    return call<{ id: string; hidden: boolean }>("patch", `/cases/${enc(caseId)}/edges/${enc(edgeId)}`, { data: { hidden } });
  }
}
