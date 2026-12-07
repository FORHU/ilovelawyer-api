import ManualEditLog from "./manual-edit-log.service";
import { fieldChanges } from "../utils/manual-edit-changes";
import CaseAccess from "../utils/case-access";
import CaseAuthorityRepo, { CaseAuthorityInput } from "../repositories/case-authority.repository";
import CitationCheckSvc from "./citation-check.service";
import LawRepo from "../repositories/law.repository";
import OrganizationRepo from "../repositories/organization.repository";
import { suggestAuthorityStance } from "../utils/authority-stance-jev";
import HttpError from "../utils/http-error";
import CitationCheckRepo from "../repositories/citation-check.repository";
import { KrAuthorityVerification, lookupKrAuthority, savedKrAuthority } from "../legal/law-source/kr/kr-authority";

export default class CaseAuthoritySvc {
  static async create(
    caseId: string,
    userId: string,
    data: Omit<CaseAuthorityInput, "resolvedLawId" | "krAuthority" | "source" | "jevStance" | "jevConfidence">,
  ) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const groundLabel = await CaseAuthoritySvc.assertGround(caseId, data.findingId);

    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const kr = tenantCode === "KR" ? await CaseAuthoritySvc.resolveKr(caseId, data.kind, data.citation) : null;
    const resolved = kr ? CaseAuthoritySvc.krLink(kr) : await CitationCheckSvc.resolveAuthority(data.citation ?? undefined, tenantCode);

    // Jev's second opinion on the stance (null when its flag is off or the call fails — the row is
    // saved either way, and the lawyer's own stance is never overwritten).
    const law = !kr && resolved.lawId ? await LawRepo.findById(resolved.lawId) : null;
    const jev = kr ? null : await suggestAuthorityStance({
      ground: groundLabel,
      title: data.title,
      subtitle: data.subtitle,
      citation: data.citation,
      rationale: data.rationale,
      lawText: law ? [law.summary, law.facts, law.disposition].filter(Boolean).join("\n\n") : null,
    });

    const row = await CaseAuthorityRepo.create(caseId, {
      ...data,
      resolvedLawId: resolved.lawId,
      ...(kr && { krAuthority: kr }),
      source: "MANUAL",
      jevStance: jev?.stance ?? null,
      jevConfidence: jev?.confidence ?? null,
    });
    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "authority.create", payload: { id: row.id, stance: row.stance } });
    await ManualEditLog.record(caseId, userId, { pane: "law", kind: "authority", itemId: row.id, action: "added", label: row.title });
    return { ...row, resolvedAuthority: resolved.authority };
  }

  static async update(
    caseId: string,
    id: string,
    userId: string,
    data: Partial<Pick<CaseAuthorityInput, "stance" | "title" | "subtitle" | "citation" | "rationale" | "findingId">>,
  ) {
    await CaseAccess.assertCanEdit(caseId, userId);
    await CaseAuthoritySvc.assertGround(caseId, data.findingId);
    const before = await CaseAuthorityRepo.find(id, caseId);
    if (!before) throw new HttpError("Authority not found", 404);

    // An emptied optional box is stored as null, not "".
    const patch: Parameters<typeof CaseAuthorityRepo.update>[2] = { ...data };
    for (const key of ["subtitle", "citation", "rationale"] as const) {
      if (patch[key] === "") patch[key] = null;
    }

    // A changed citation may now point at a different law (or none) — re-resolve it the same way
    // create does, so the panel's source link follows the edit. Resolved only when the citation
    // was sent, so a stance-only change never re-runs the lookup.
    let resolvedAuthority: Awaited<ReturnType<typeof CitationCheckSvc.resolveAuthority>>["authority"] | undefined;
    let expectedUpdatedAt: Date | undefined;
    if (data.citation !== undefined) {
      const tenantCode = await CaseAccess.resolveTenantCode(caseId);
      const kr = tenantCode === "KR"
        ? (patch.citation?.trim() === before.citation?.trim() ? savedKrAuthority(before.krAuthority) : null)
          ?? await CaseAuthoritySvc.resolveKr(caseId, before.kind, patch.citation)
        : null;
      if (kr) {
        patch.krAuthority = kr;
        expectedUpdatedAt = before.updatedAt;
      }
      const resolved = kr ? CaseAuthoritySvc.krLink(kr) : await CitationCheckSvc.resolveAuthority(patch.citation ?? undefined, tenantCode);
      patch.resolvedLawId = resolved.lawId;
      resolvedAuthority = resolved.authority;
    }

    const row = await CaseAuthorityRepo.update(id, caseId, patch, expectedUpdatedAt);
    if (!row) throw new HttpError("Authority not found", 404);
    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "authority.update", payload: { id } });
    await ManualEditLog.record(caseId, userId, {
      pane: "law",
      kind: "authority",
      itemId: id,
      action: "edited",
      label: row.title,
      changes: fieldChanges(before, patch, { stance: "value", title: "value", subtitle: "value", citation: "value", rationale: "text", findingId: "text" }),
    });
    return resolvedAuthority === undefined ? row : { ...row, resolvedAuthority };
  }

  private static async resolveKr(caseId: string, kind: CaseAuthorityInput["kind"], reference?: string | null): Promise<KrAuthorityVerification> {
    if (!reference?.trim()) return { status: "UNVERIFIED" };
    const checks = await CitationCheckRepo.list(caseId);
    for (const check of checks) {
      if (check.citedReference?.trim() !== reference.trim()) continue;
      const saved = savedKrAuthority(check.krAuthority);
      if (saved?.kind === kind && saved.lawId === check.resolvedLawId) return saved;
    }
    const { verification } = await lookupKrAuthority(reference);
    return verification.status === "VERIFIED" && verification.kind !== kind ? { status: "UNVERIFIED" } : verification;
  }

  private static krLink(verification: KrAuthorityVerification) {
    if (verification.status !== "VERIFIED") return { lawId: null, authority: null };
    const { lawId, title, url } = verification;
    return { lawId, authority: { lawId, title, jurisUrl: url } };
  }

  static async delete(caseId: string, id: string, userId: string) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const before = await CaseAuthorityRepo.find(id, caseId);
    const deleted = await CaseAuthorityRepo.delete(id, caseId);
    if (!deleted) throw new HttpError("Authority not found", 404);
    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "authority.delete", payload: { id } });
    if (before) await ManualEditLog.record(caseId, userId, { pane: "law", kind: "authority", itemId: id, action: "removed", label: before.title });
  }

  /** Returns the ground's label, or null when no ground was given. */
  private static async assertGround(caseId: string, findingId: string | null | undefined) {
    if (!findingId) return null;
    const label = await CaseAuthorityRepo.findGroundLabel(findingId, caseId);
    if (!label) throw new HttpError("findingId must be a legal issue on this case", 400);
    return label;
  }
}
