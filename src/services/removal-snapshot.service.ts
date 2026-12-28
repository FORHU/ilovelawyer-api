import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import type { RemovalSnapshot } from "../types/proposed-edit";

export type { RemovalSnapshot };

/**
 * What a removal takes with it, so Undo can put the item back exactly — under its own id, so that
 * everything which refers to it by id (annotations, procedure links, theory and map references,
 * the change log) is attached to it again.
 *
 * Read from the database schema rather than listed by hand, so a new relation is covered without
 * touching this file:
 *  - the item's own row;
 *  - every row the database deletes with it (onDelete: Cascade), and theirs in turn;
 *  - every row whose link to it the database clears (onDelete: SetNull);
 *  - its Case Graph nodes, their dependency edges and evidence links (CaseGraphNode/-Edge,
 *    CaseEdge), which pane services remove by hand;
 *  - annotations on any of those rows.
 * Rows are kept as stored — sealed fields stay sealed — and written back the same way.
 */

type Data = Record<string, unknown>;

type Field = Prisma.DMMF.Field;
const models = () => Prisma.dmmf.datamodel.models;
const modelOf = (name: string) => {
  const model = models().find((m) => m.name === name);
  if (!model) throw new Error(`Unknown model ${name}`);
  return model;
};
// The delegate for a model: prisma.witness for Witness. Typed loosely: the model is only known at run time.
type Delegate = {
  findMany(args: unknown): Promise<Data[]>;
  findUnique(args: unknown): Promise<Data | null>;
  create(args: unknown): Promise<Data>;
  createMany(args: unknown): Promise<unknown>;
  updateMany(args: unknown): Promise<unknown>;
  deleteMany(args: unknown): Promise<unknown>;
};
const delegate = (db: Prisma.TransactionClient | typeof prisma, model: string) =>
  (db as unknown as Record<string, Delegate>)[model.charAt(0).toLowerCase() + model.slice(1)];

/** Relations on other models that point at `model` through one foreign-key column, with what a
 * delete of `model` does to them. Prisma's default for an optional relation is SetNull. */
function referrers(model: string) {
  return models().flatMap((m) =>
    m.fields
      .filter(
        (f) =>
          f.kind === "object" &&
          f.type === model &&
          f.relationFromFields?.length === 1 &&
          (f.relationToFields?.length ? f.relationToFields[0] === "id" : true),
      )
      .map((f) => {
        const fk = f.relationFromFields![0];
        const fkField = m.fields.find((x) => x.name === fk)!;
        const onDelete = f.relationOnDelete ?? (fkField.isRequired ? "Restrict" : "SetNull");
        return { model: m.name, fk, onDelete };
      }),
  );
}

/** A captured row made ready to write again: JSON nulls as the database's null, and only the
 * model's own columns. */
function writable(model: string, data: Data): Data {
  const out: Data = {};
  for (const f of modelOf(model).fields) {
    if (f.kind !== "scalar" && f.kind !== "enum") continue;
    if (!(f.name in data)) continue;
    const value = data[f.name];
    out[f.name] = value === null && f.type === "Json" ? Prisma.DbNull : value;
  }
  return out;
}

/** The relations this row points at through a foreign key, other than `except`. */
function outgoing(model: string, except?: string): { field: Field; fk: string; target: string; key: string }[] {
  const m = modelOf(model);
  return m.fields
    .filter((f) => f.kind === "object" && f.relationFromFields?.length === 1 && f.relationFromFields[0] !== except)
    .map((f) => ({ field: m.fields.find((x) => x.name === f.relationFromFields![0])!, fk: f.relationFromFields![0], target: f.type, key: f.relationToFields?.[0] ?? "id" }));
}

export default class RemovalSnapshotSvc {
  /** Everything a delete of `model` row `id` on `caseId` will take away. Call right before it. */
  static async capture(model: string, id: string, caseId: string): Promise<RemovalSnapshot> {
    const rows: RemovalSnapshot["rows"] = [];
    const links: RemovalSnapshot["links"] = [];
    const seen = new Set<string>();

    const walk = async (current: string, row: Data) => {
      const rowId = typeof row.id === "string" ? row.id : null;
      if (rowId && seen.has(`${current}:${rowId}`)) return;
      if (rowId) seen.add(`${current}:${rowId}`);
      rows.push({ model: current, data: row });
      if (!rowId) return; // a row keyed some other way: nothing points at it by id
      for (const ref of referrers(current)) {
        if (ref.onDelete === "Cascade") {
          const children = await delegate(prisma, ref.model).findMany({ where: { [ref.fk]: rowId } });
          for (const child of children) await walk(ref.model, child);
        } else if (ref.onDelete === "SetNull") {
          const linked = await delegate(prisma, ref.model).findMany({ where: { [ref.fk]: rowId }, select: { id: true } });
          if (linked.length) links.push({ model: ref.model, field: ref.fk, ids: linked.map((r) => String(r.id)), value: rowId });
        }
      }
    };

    const root = await delegate(prisma, model).findUnique({ where: { id } });
    if (!root) throw new HttpError("Item not found", 404);
    await walk(model, root);

    const ids = rows.flatMap((r) => (typeof r.data.id === "string" ? [r.data.id] : []));
    const graphNodes = await prisma.caseGraphNode.findMany({ where: { caseId, refId: { in: ids } } });
    const nodeIds = graphNodes.map((n) => n.id);
    const touching = { OR: [{ sourceNodeId: { in: nodeIds } }, { targetNodeId: { in: nodeIds } }] };
    const [graphEdges, caseEdges] = await Promise.all([
      nodeIds.length ? prisma.caseGraphEdge.findMany({ where: touching }) : [],
      nodeIds.length ? prisma.caseEdge.findMany({ where: { OR: [{ sourceEntityId: { in: nodeIds } }, { targetEntityId: { in: nodeIds } }] } }) : [],
    ]);
    // Annotations sit on a graph node or link (or a decision or chunk), by id with no foreign key.
    const targets = [...ids, ...nodeIds, ...caseEdges.map((e) => e.id)];
    const annotations = await prisma.annotation.findMany({ where: { caseId, targetId: { in: targets } } });
    // Through JSON, as it will be stored on the proposal, so capture and restore see the same values.
    return JSON.parse(
      JSON.stringify({ version: 1, rows, links, graphNodes, graphEdges, caseEdges, annotations, takenAt: new Date().toISOString() }),
    ) as RemovalSnapshot;
  }

  /**
   * Puts a removed item back from its snapshot, in one transaction. Rows come back under their own
   * ids. A row that pointed at something since deleted elsewhere keeps the rest of itself with that
   * link cleared, or — when the link is required — stays out with everything under it. Links the
   * removal cleared are restored only where nothing has been linked there since. Refuses, changing
   * nothing, if the item itself can't come back (its id is taken again, or its case is gone).
   */
  static async restore(snapshot: RemovalSnapshot): Promise<{ skipped: number }> {
    return prisma.$transaction(async (tx) => {
      const restored = new Set<string>();
      const dropped = new Set<string>();
      let skipped = 0;
      for (const [index, { model, data }] of snapshot.rows.entries()) {
        const row = writable(model, data);
        let ok = true;
        for (const rel of outgoing(model)) {
          const value = row[rel.fk];
          if (value === null || value === undefined) continue;
          if (dropped.has(String(value))) {
            ok = false;
            break;
          }
          if (restored.has(String(value))) continue;
          const exists = await delegate(tx, rel.target).findUnique({ where: { [rel.key]: value }, select: { [rel.key]: true } });
          if (exists) continue;
          if (rel.field.isRequired) {
            ok = false;
            break;
          }
          row[rel.fk] = null;
        }
        if (!ok) {
          if (index === 0) throw new HttpError("This item can't be put back: what it belonged to has been removed", 409);
          dropped.add(String(data.id));
          skipped++;
          continue;
        }
        if (index === 0 && (await delegate(tx, model).findUnique({ where: { id: data.id } }))) {
          throw new HttpError("This item is already back", 409);
        }
        await delegate(tx, model).create({ data: row });
        restored.add(String(data.id));
      }

      for (const link of snapshot.links) {
        if (!restored.has(link.value)) continue;
        await delegate(tx, link.model).updateMany({ where: { id: { in: link.ids }, [link.field]: null }, data: { [link.field]: link.value } });
      }

      if (snapshot.graphNodes.length) {
        await tx.caseGraphNode.createMany({ data: snapshot.graphNodes.map((n) => writable("CaseGraphNode", n)) as never, skipDuplicates: true });
      }
      const nodeIds = new Set(
        (await tx.caseGraphNode.findMany({
          where: {
            id: {
              in: [
                ...snapshot.graphEdges.flatMap((e) => [String(e.sourceNodeId), String(e.targetNodeId)]),
                ...snapshot.caseEdges.flatMap((e) => [String(e.sourceEntityId), String(e.targetEntityId)]),
              ],
            },
          },
          select: { id: true },
        })).map((n) => n.id),
      );
      const graphEdges = snapshot.graphEdges.filter((e) => nodeIds.has(String(e.sourceNodeId)) && nodeIds.has(String(e.targetNodeId)));
      if (graphEdges.length) {
        await tx.caseGraphEdge.createMany({ data: graphEdges.map((e) => writable("CaseGraphEdge", e)) as never, skipDuplicates: true });
      }
      const caseEdges = await RemovalSnapshotSvc.restoreCaseEdges(snapshot.caseEdges, tx, nodeIds);
      const back = new Set([...restored, ...nodeIds, ...caseEdges]);
      for (const n of snapshot.graphNodes) back.add(String(n.id));
      const annotations = snapshot.annotations.filter((a) => back.has(String(a.targetId)));
      if (annotations.length) {
        await tx.annotation.createMany({ data: annotations.map((a) => writable("Annotation", a)) as never, skipDuplicates: true });
      }
      return { skipped };
    });
  }

  /**
   * Writes evidence links back where both of their nodes exist, and takes them out of the archive
   * their delete put them in (the archive_case_edge trigger), since they're live again. Returns
   * the ids of the links written. `nodeIds`, when given, is the set of nodes known to exist.
   */
  static async restoreCaseEdges(edges: Data[], db: Prisma.TransactionClient | typeof prisma = prisma, nodeIds?: Set<string>): Promise<string[]> {
    if (!edges.length) return [];
    const known =
      nodeIds ??
      new Set(
        (await db.caseGraphNode.findMany({
          where: { id: { in: edges.flatMap((e) => [String(e.sourceEntityId), String(e.targetEntityId)]) } },
          select: { id: true },
        })).map((n) => n.id),
      );
    const live = edges.filter((e) => known.has(String(e.sourceEntityId)) && known.has(String(e.targetEntityId)));
    if (!live.length) return [];
    await db.caseEdge.createMany({ data: live.map((e) => writable("CaseEdge", e)) as never, skipDuplicates: true });
    for (const e of live) {
      await db.caseEdgeArchive.deleteMany({
        where: {
          caseId: String(e.caseId),
          sourceEntityId: String(e.sourceEntityId),
          targetEntityId: String(e.targetEntityId),
          relationType: e.relationType as Prisma.CaseEdgeArchiveWhereInput["relationType"],
          createdAt: new Date(String(e.createdAt)),
        },
      });
    }
    return live.map((e) => String(e.id));
  }
}
