import ManualEditLog from "./manual-edit-log.service";
import CaseChangeReads from "./case-change-reads";
import MindMapSvc, { type MindMapChange, type MindMapEdit } from "./mind-map.service";
import type { MindMapItem } from "../utils/response-parser";

/** The label of the case map's node `nodeId`, or null — read before an edit changes it. Never
 * throws: it only names the point in the change log. */
export async function mapPointLabel(caseId: string, nodeId: string): Promise<string | null> {
  try {
    const find = (node: MindMapItem | null | undefined): MindMapItem | null => {
      if (!node) return null;
      if (node.id === nodeId) return node;
      for (const child of node.children ?? []) {
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    };
    return find(await CaseChangeReads.mindMap(caseId))?.label ?? null;
  } catch {
    return null;
  }
}

/**
 * A lawyer's rename / add / delete on the case map, and stepping it back — with its change-log
 * row. Shared by the map's own routes (CaseMindMapCtrl) and an edit applied from the case chat,
 * so the two are logged the same way.
 */
export default class CaseMindMapEditSvc {
  static async edit(caseId: string, userId: string, edit: MindMapEdit): Promise<MindMapChange> {
    const before = await mapPointLabel(caseId, edit.nodeId);
    const result = await MindMapSvc.editCaseNode({ userId, caseId, edit });
    // "add" names the parent node; the new point is the label sent.
    await ManualEditLog.record(caseId, userId, {
      pane: "mindMap",
      kind: "mapPoint",
      itemId: edit.nodeId,
      action: edit.op === "add" ? "added" : edit.op === "delete" ? "removed" : "edited",
      label: edit.op === "delete" ? (before ?? "Map point") : edit.label,
      changes: edit.op === "rename" ? [{ field: "label", from: before ?? null, to: edit.label }] : undefined,
    });
    return result;
  }

  /** Steps the map back one version; with `expectedVersion`, only if it is still that version. */
  static async revert(caseId: string, userId: string, expectedVersion?: number): Promise<MindMapChange> {
    const result = await MindMapSvc.revertCaseMap({ userId, caseId, expectedVersion });
    await ManualEditLog.record(caseId, userId, { pane: "mindMap", kind: "mapPoint", action: "reverted", label: "Visual Strategy Map" });
    return result;
  }
}
