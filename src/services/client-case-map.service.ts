import prisma from "../lib/prisma";
import GraphifyClient, { type GraphifyGraph } from "../lib/graphify-client";
import DocumentRepo from "../repositories/document.repository";
import MissingEvidenceRepo from "../repositories/missing-evidence.repository";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { firmScope } from "../utils/workspace";
import { openDocumentNote } from "../repositories/document-note.repository";
import { buildCaseMap, type CaseMap, type CaseMapGraphState, type CaseMapInput, type CaseMapSource } from "../utils/case-map";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientTimeline from "./client-timeline.service";

type Graph = CaseMapInput["graph"];

/** Graphify's links between documents and the people it found in each. Off, building or failing never
 * hides the map: the items still show and `state` says why there are no links. */
export async function readGraph(load: () => Promise<GraphifyGraph>): Promise<Graph> {
  const empty = (state: CaseMapGraphState): Graph => ({ state, edges: [], people: new Map() });
  let graph: GraphifyGraph;
  try {
    graph = await load();
  } catch (err) {
    if (err instanceof HttpError && err.code === "GRAPHIFY_DISABLED") return empty("disabled");
    logger.warn("Case map: graph unavailable", { err: (err as Error).message });
    return empty("error");
  }
  const build = graph.attributes.build as { finishedAt?: string | null } | null | undefined;
  const people = new Map<string, string[]>();
  for (const node of graph.nodes) {
    const entities = (node.attributes.entities ?? []) as { type?: string; name?: string }[];
    const names = [...new Set(entities.filter((e) => e.type === "PERSON" && e.name).map((e) => e.name!))];
    if (names.length) people.set(node.key, names);
  }
  return {
    state: build?.finishedAt ? "ready" : "building",
    edges: graph.edges.map((e) => ({
      id: e.key,
      source: e.source,
      target: e.target,
      kind: String(e.attributes.kind ?? ""),
      weight: typeof e.attributes.weight === "number" ? e.attributes.weight : 1,
    })),
    people,
  };
}

function dateSource(origin: string, legacySource: string | undefined): CaseMapSource {
  if (origin === "CLIENT") return "upload";
  if (origin === "STORED" && legacySource === "LAWYER") return "lawyer";
  return "intake";
}

/** Every read the map needs. Kept apart so tests can swap them without a database. */
export const caseMapReads = {
  loadCase: (workspace: ClientWorkspace, caseId: string) => ClientCaseSvc.load(workspace, caseId),
  documents: async (workspace: ClientWorkspace, caseId: string, rows: Awaited<ReturnType<typeof ClientCaseSvc.load>>["documents"]) => {
    const details = new Map((await DocumentRepo.findGraphNodes(rows.map((d) => d.id), caseId, firmScope(workspace.id))).map((d) => [d.id, d]));
    return rows.map((d) => ({
      id: d.id,
      name: d.name,
      mimeType: details.get(d.id)?.mimeType ?? null,
      pageCount: details.get(d.id)?.pageCount ?? null,
      uploadedAt: d.createdAt,
      evidenceSource: d.evidenceSource ?? null,
      note: openDocumentNote(d.clientNote),
    }));
  },
  missing: (caseId: string) => MissingEvidenceRepo.listClientIntake(caseId),
  dates: async (workspace: ClientWorkspace, caseId: string): Promise<CaseMapInput["dates"]> => {
    const [events, legacy] = await Promise.all([
      ClientTimeline.list(workspace, caseId),
      prisma.caseTimelineEvent.findMany({ where: { caseId }, select: { id: true, source: true, createdAt: true } }),
    ]);
    const stored = new Map(legacy.map((row) => [row.id, row]));
    return events.map((e) => ({
      id: e.id,
      title: e.title,
      date: e.date,
      datePrecision: e.datePrecision,
      explanation: e.explanation,
      source: dateSource(e.origin, stored.get(e.id)?.source),
      addedAt: stored.get(e.id)?.createdAt ?? null,
    }));
  },
  graph: (caseId: string) => readGraph(() => GraphifyClient.caseGraph(caseId, {})),
  /** The client app never writes CaseView, so anyone else's row is a lawyer on the case opening it. */
  lawyerOpenedAt: async (caseId: string, userId: string) =>
    (await prisma.caseView.aggregate({ where: { caseId, userId: { not: userId } }, _max: { lastOpenedAt: true } }))._max.lastOpenedAt ?? null,
  lastVisit: async (caseId: string, userId: string) =>
    (await prisma.caseMapVisit.findUnique({ where: { caseId_userId: { caseId, userId } }, select: { visitedAt: true } }))?.visitedAt ?? null,
  storeVisit: async (caseId: string, userId: string, at: Date) => {
    await prisma.caseMapVisit.upsert({ where: { caseId_userId: { caseId, userId } }, create: { caseId, userId, visitedAt: at }, update: { visitedAt: at } });
  },
};

/** The client app's case map. A plain read: no AI, no consent check, the same workspace check as the graph. */
export default class ClientCaseMapSvc {
  /** `timeZone` is the client's (the app sends it); an unknown one counts days in UTC. */
  static async caseMap(workspace: ClientWorkspace, userId: string, caseId: string, now = new Date(), timeZone = "UTC"): Promise<CaseMap> {
    const row = await caseMapReads.loadCase(workspace, caseId);
    const [documents, missing, dates, graph, lawyerOpenedAt, lastVisitAt] = await Promise.all([
      caseMapReads.documents(workspace, caseId, row.documents),
      caseMapReads.missing(caseId),
      caseMapReads.dates(workspace, caseId),
      caseMapReads.graph(caseId),
      caseMapReads.lawyerOpenedAt(caseId, userId),
      caseMapReads.lastVisit(caseId, userId),
    ]);
    const map = buildCaseMap({ documents, missing, dates, graph, lastVisitAt, lawyerOpenedAt }, now, timeZone);
    return { ...map, previousVisitAt: lastVisitAt?.toISOString() ?? null };
  }

  /** Called once the map has drawn. Returns the visit before this one, so a second tab still knows what was New. */
  static async markVisit(workspace: ClientWorkspace, userId: string, caseId: string, now = new Date()): Promise<{ previousVisitAt: string | null }> {
    await caseMapReads.loadCase(workspace, caseId);
    const previous = await caseMapReads.lastVisit(caseId, userId);
    await caseMapReads.storeVisit(caseId, userId, now);
    return { previousVisitAt: previous?.toISOString() ?? null };
  }
}
