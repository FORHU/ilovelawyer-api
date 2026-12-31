import ManualEditLog from "./manual-edit-log.service";
import { fieldChanges } from "../utils/manual-edit-changes";
import CaseAccess from "../utils/case-access";
import CitationCheckRepo from "../repositories/citation-check.repository";
import { evaluateCitation, hasExactQuote } from "../utils/citation-validity";
import LegalRagRepo from "../repositories/legal-rag.repository";
import LawRepo from "../repositories/law.repository";
import OrganizationRepo from "../repositories/organization.repository";
import { resolveCitationToLaw } from "../utils/citation-resolution";
import { resolveUkCitationToLaw, resolveUkLegislationTitleToLaw } from "../utils/uk-citation-resolution";
import { parseCitedReference } from "./citation-map.service";
import { classifyProposition } from "../utils/citation-proposition";
import { detectPinpoint } from "../utils/citation-pinpoint";
import { fetchOfficialText, FetchedOfficialText, legislationWarnings } from "../utils/citation-source-text";
import { CitationCheck, CitationSourceWarning, CitationValidityStatus, OfficialTextSource } from "@prisma/client";
import HttpError from "../utils/http-error";
import { TenantCode } from "../types/tenant-code";
import { ResolvedCitationAuthority } from "../types/citation-check.types";
import { lookupKrAuthority, savedKrAuthority } from "../legal/law-source/kr/kr-authority";

/** How the change log names a citation: its reference, else the start of the quoted text. */
function citationLabel(row: { citedReference: string | null; quotedText: string }): string {
  return row.citedReference || (row.quotedText.length > 80 ? `${row.quotedText.slice(0, 80)}…` : row.quotedText);
}

export default class CitationCheckSvc {
  static async list(caseId: string, userId: string) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    return CitationCheckRepo.list(caseId);
  }

  static async check(
    caseId: string,
    userId: string,
    body: {
      quotedText: string;
      citedReference?: string;
      sourceUrl?: string;
      officialText?: string;
      legalRagId?: string;
      pinpoint?: string;
    },
  ) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);

    let officialText = body.officialText?.trim() || null;
    let officialTextSource: OfficialTextSource | null = officialText ? "LAWYER" : null;
    if (!officialText && body.legalRagId) {
      // The legalRagId corpus is PH-only (see legal/legal-knowledge-provider.ts) — never read it
      // for a non-PH case, even though the id itself isn't secret/tenant-scoped data.
      if (tenantCode !== "PH") {
        throw new HttpError("legalRagId citations require the PH case-law corpus, not available for this case's tenantCode", 400);
      }
      const id = BigInt(body.legalRagId);
      const doc = await LegalRagRepo.findById(id).catch(() => null);
      officialText = doc?.full_text ?? doc?.formatted_markdown ?? null;
      if (officialText) officialTextSource = "PH_LAW";
    }

    const evaluated = await CitationCheckSvc.evaluate(
      {
        quotedText: body.quotedText,
        citedReference: body.citedReference,
        officialText,
        officialTextSource,
        officialTextRef: null,
        pinpoint: body.pinpoint,
      },
      tenantCode,
      tenantCode === "UK" ? await CaseAccess.resolveUkJurisdiction(caseId) : null,
    );

    const row = await CitationCheckRepo.create(caseId, {
      quotedText: body.quotedText,
      citedReference: body.citedReference ?? null,
      sourceUrl: body.sourceUrl ?? null,
      ...evaluated.fields,
    });

    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "citation.check", payload: { id: row.id, status: row.status } });
    return { ...row, resolvedAuthority: evaluated.authority };
  }

  /** Edits an existing citation. A field left out (undefined) is kept; "" or null clears it.
   * Every edit re-runs the same verification a new check gets (validity, authority resolution,
   * proposition type, pinpoint) — otherwise the stored status and authority link would describe
   * the old text, not what the lawyer just saved. */
  static async update(
    caseId: string,
    id: string,
    userId: string,
    body: {
      quotedText?: string;
      citedReference?: string | null;
      sourceUrl?: string | null;
      officialText?: string | null;
      pinpoint?: string | null;
    },
  ) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const existing = await CitationCheckRepo.findInCase(id, caseId);
    if (!existing) throw new HttpError("Citation not found", 404);
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);

    const quotedText = body.quotedText?.trim() || existing.quotedText;
    const citedReference = body.citedReference === undefined ? existing.citedReference : body.citedReference?.trim() || null;

    // The official text (#364). A fetched passage was chosen for the old quote and reference, so it's
    // fetched again when either changes. The edit form prefills whatever is stored, so the fetched
    // passage coming back unchanged isn't the lawyer's text; anything else they send is.
    const wasFetched = !!existing.officialTextSource && existing.officialTextSource !== "LAWYER";
    const sentText = body.officialText === undefined ? undefined : body.officialText?.trim() || null;
    let officialText: string | null;
    let officialTextSource: OfficialTextSource | null;
    let officialTextRef: string | null;
    if (sentText === undefined || (wasFetched && sentText === existing.officialText)) {
      const stale = wasFetched && (quotedText !== existing.quotedText || citedReference !== existing.citedReference);
      officialText = stale ? null : existing.officialText;
      officialTextSource = stale ? null : existing.officialTextSource;
      officialTextRef = stale ? null : existing.officialTextRef;
    } else {
      officialText = sentText;
      officialTextSource = sentText ? "LAWYER" : null;
      officialTextRef = null;
    }

    const merged = {
      quotedText,
      citedReference,
      sourceUrl: body.sourceUrl === undefined ? existing.sourceUrl : body.sourceUrl?.trim() || null,
      officialText,
    };
    // An untouched pinpoint isn't carried over: the quote or reference may have changed, and a
    // stale auto-detected pinpoint would then point at the wrong passage. Only a lawyer-typed one
    // (sent with the edit) is kept; otherwise it's re-detected exactly as on a new check.
    const evaluated = await CitationCheckSvc.evaluate(
      { ...merged, officialTextSource, officialTextRef, pinpoint: body.pinpoint },
      tenantCode,
      tenantCode === "UK" ? await CaseAccess.resolveUkJurisdiction(caseId) : null,
      existing,
    );

    const row = await CitationCheckRepo.update(id, caseId, { ...merged, ...evaluated.fields }, tenantCode === "KR" ? existing.checkedAt : undefined);
    if (!row) throw new HttpError("Citation not found", 404);

    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "citation.update", payload: { id, status: row.status } });
    await ManualEditLog.record(caseId, userId, {
      pane: "law",
      kind: "citation",
      itemId: id,
      action: "edited",
      label: citationLabel(row),
      changes: fieldChanges(existing, body, { quotedText: "text", citedReference: "value", sourceUrl: "value", officialText: "text", pinpoint: "value" }),
    });
    return { ...row, resolvedAuthority: evaluated.authority };
  }

  static async delete(caseId: string, id: string, userId: string) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const before = await CitationCheckRepo.findInCase(id, caseId);
    const deleted = await CitationCheckRepo.delete(id, caseId);
    if (!deleted) throw new HttpError("Citation not found", 404);
    if (before) await ManualEditLog.record(caseId, userId, { pane: "law", kind: "citation", itemId: id, action: "removed", label: citationLabel(before) });
    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "citation.delete", payload: { id } });
  }

  /** The verification shared by a new check and an edit. When there's no official text, it's
   * fetched from the authority the citation resolves to (#364) before checking — see
   * citation-source-text.ts. */
  private static async evaluate(
    input: {
      quotedText: string;
      citedReference?: string | null;
      officialText: string | null;
      officialTextSource: OfficialTextSource | null;
      officialTextRef: string | null;
      pinpoint?: string | null;
    },
    tenantCode: TenantCode,
    /** The case's UK legal system (Case.ukJurisdiction), for #365's extent warning. */
    ukJurisdiction: string | null = null,
    previous?: CitationCheck,
  ) {
    if (tenantCode === "KR") return CitationCheckSvc.evaluateKr(input, previous);
    const citedReference = input.citedReference ?? undefined;
    // Separate from the quote-vs-source text match below: does the cited authority itself
    // actually exist? Reuses the same resolution engine Citation Map uses (LawSvc.search for
    // PH, the UK Legal MCP for UK) rather than a new verification path — resolving here means
    // Citation Map's own lazy resolution (CitationMapSvc.getSeed) finds it already done.
    const resolved = await CitationCheckSvc.resolveAuthority(citedReference, tenantCode);

    let { officialText, officialTextSource, officialTextRef } = input;
    // Fetched when there's no text to check against — and, for a UK Act section, even when the
    // lawyer pasted it: whether the section is in force and where it reaches (#365) don't depend
    // on the words, so their text is kept and only the section's status is used.
    const citesUkSection = tenantCode === "UK" && !!resolved.ukSection;
    let fetched: FetchedOfficialText | null = null;
    let usedFetchedText = false;
    if (resolved.lawId && (!officialText || citesUkSection)) {
      fetched = await fetchOfficialText({ tenantCode, lawId: resolved.lawId, quote: input.quotedText, ukSection: resolved.ukSection });
      if (fetched?.text && !officialText) {
        officialText = fetched.text;
        officialTextSource = fetched.source;
        officialTextRef = fetched.ref;
        usedFetchedText = true;
      }
    }
    const warnings = fetched?.legislation ? legislationWarnings(fetched.legislation, ukJurisdiction) : [];

    // A lawyer-typed pinpoint always wins; then the paragraph the fetch found; then, for a
    // resolved UK judgment, a search of its text.
    const pinpointPromise = input.pinpoint?.trim()
      ? Promise.resolve(input.pinpoint.trim())
      : fetched?.pinpoint
        ? Promise.resolve(fetched.pinpoint)
        : detectPinpoint(resolved.lawId, input.quotedText);

    const [result, proposition, pinpoint] = await Promise.all([
      evaluateCitation({ quotedText: input.quotedText, officialText, citedReference }),
      classifyProposition(input.quotedText, officialText, tenantCode),
      pinpointPromise,
    ]);

    // Say where the text came from, or why there wasn't any — the lawyer should be able to see
    // what the check was (or wasn't) based on.
    let notes = result.notes;
    if (usedFetchedText) notes = `Checked against ${fetched!.label}. ${result.notes}`;
    else if (!officialText && fetched?.legislation?.inForce === false) {
      notes = "Its text is no longer published, so the quote couldn't be checked against it.";
    } else if (!officialText && resolved.lawId) {
      notes = `Couldn't load the text of ${resolved.authority?.title ?? "the cited authority"} to check against. Paste the source passage under Add details to check it.`;
    }
    // A warning about the law itself goes first: it matters whatever the quote's status.
    if (warnings.length > 0) notes = `Warning: ${fetched!.label} — ${warnings.map((w) => w.message).join(" ")} ${notes}`;

    return {
      fields: {
        officialText,
        officialTextSource,
        officialTextRef,
        status: result.status,
        notes,
        resolvedLawId: resolved.lawId,
        resolutionConfidence: resolved.confidence,
        pinpoint,
        propositionType: proposition?.type ?? null,
        sourceWarnings: warnings.map((w) => w.code as CitationSourceWarning),
      },
      authority: resolved.authority,
    };
  }

  private static async evaluateKr(
    input: {
      quotedText: string;
      citedReference?: string | null;
      officialText: string | null;
      officialTextSource: OfficialTextSource | null;
      pinpoint?: string | null;
    },
    previous?: CitationCheck,
  ) {
    const sameReference = !!input.citedReference && input.citedReference.trim() === previous?.citedReference?.trim();
    const prior = sameReference ? savedKrAuthority(previous?.krAuthority) : null;
    const priorPassage = prior && previous?.officialTextSource === "KR_LIBRARY" ? previous.officialText : null;
    const lookup = prior && priorPassage
      ? { verification: prior, passage: priorPassage }
      : await lookupKrAuthority(input.citedReference);
    const { passage } = lookup;
    const verification = lookup.verification.status === "VERIFIED" ? lookup.verification : prior ?? lookup.verification;
    const manualText = input.officialTextSource === "LAWYER" || input.officialTextSource === null ? input.officialText : null;
    const sameVerifiedQuote = !!prior && verification === prior && previous?.quotedText === input.quotedText && previous.status === "VALID";
    const matches = passage ? hasExactQuote(passage, input.quotedText) : sameVerifiedQuote;
    const authority = verification.status === "VERIFIED"
      ? { lawId: verification.lawId, title: verification.title, jurisUrl: verification.url }
      : null;
    const status: CitationValidityStatus = matches ? "VALID" : passage ? "INVALID" : "UNVERIFIED";
    const notes = matches
      ? "The quotation appears in the verified Korean source passage. Claim support is a separate assessment."
      : passage
        ? "The quotation was not found in the verified Korean source passage."
        : verification.status === "VERIFIED"
          ? "The Korean authority was verified. Its source passage is unavailable for this quotation check."
          : verification.status === "UNAVAILABLE"
            ? "The Korean Library is unavailable. Try the citation check again later."
            : "No exact Korean authority match was verified.";

    return {
      fields: {
        officialText: manualText ?? passage,
        officialTextSource: manualText ? input.officialTextSource : passage ? "KR_LIBRARY" as const : null,
        officialTextRef: passage && !manualText && verification.status === "VERIFIED" ? verification.passageRef : null,
        status,
        notes,
        resolvedLawId: authority?.lawId ?? null,
        resolutionConfidence: authority ? 1 : null,
        krAuthority: prior && lookup.verification.status !== "VERIFIED"
          ? { ...prior, lastAttempt: lookup.verification.status }
          : verification,
        pinpoint: input.pinpoint?.trim() || null,
        propositionType: matches ? "QUOTED" as const : null,
        sourceWarnings: [],
      },
      authority,
    };
  }

  static async resolveAuthority(
    citedReference: string | undefined,
    tenantCode: TenantCode,
  ): Promise<ResolvedCitationAuthority> {
    if (!citedReference || (tenantCode !== "PH" && tenantCode !== "UK")) {
      return { lawId: null, confidence: null, authority: null };
    }

    const resolved =
      tenantCode === "UK"
        ? await resolveUkAuthority(citedReference)
        : await resolveCitationToLaw(parseCitedReference(citedReference));

    if (!resolved) return { lawId: null, confidence: null, authority: null };

    const law = await LawRepo.findById(resolved.lawId);
    const authority = law ? { lawId: law.id, title: law.title, jurisUrl: law.jurisUrl } : null;
    const ukSection = tenantCode === "UK" ? ((resolved as { section?: string | null }).section ?? null) : null;
    return { lawId: resolved.lawId, confidence: resolved.confidence, authority, ukSection };
  }
}

/** A UK statute cited the way the AI writes it ("Housing Act 2004, s 213") is refused by the
 * OSCOLA resolver, which only takes "s.N Act YYYY", so every such Law & Precedent suggestion was
 * dropped (4 suggested, 0 kept on UK dev, Dec 30). Like the chat's citation links
 * (legal-citation-link-rewrite.ts), legislation is looked up by its title first. */
const UK_LEGISLATION_LABEL = /\b(Act|Regulations|Order|Rules|Measure)\s+\d{4}\b/i;
const UK_PINPOINT = /,\s*(?:ss?\.?|sections?)\s*(\d+[A-Z]*)/i;

/** A neutral citation ("[2013] EWCA Civ 669", "[2011] EWHC 2003 (QB)", "[2020] UKUT 123 (LC)") or a
 * law report ("[1990] 2 AC 605") inside a longer label. */
const UK_NEUTRAL_CITATION = /\[\d{4}\]\s+[A-Z]{2,8}(?:\s+(?:Civ|Crim))?\s+\d+(?:\s*\([A-Za-z]+\))?/;
const UK_LAW_REPORT = /\[\d{4}\]\s+\d+\s+[A-Z][A-Za-z]*\.?\s+\d+/;

/** The part of a case label the OSCOLA resolver takes. It accepts a bare neutral citation or law
 * report and rejects one with the case name in front ("Superstrike Ltd v Rodrigues [2013] EWCA Civ
 * 669"), so the case name is dropped. A label with neither is passed on as it is. */
export function ukCaseCitationForResolver(citation: string): string {
  return citation.match(UK_NEUTRAL_CITATION)?.[0] ?? citation.match(UK_LAW_REPORT)?.[0] ?? citation;
}

async function resolveUkAuthority(citation: string) {
  if (UK_LEGISLATION_LABEL.test(citation)) {
    const byTitle = await resolveUkLegislationTitleToLaw(citation);
    if (byTitle) return { ...byTitle, section: byTitle.section ?? citation.match(UK_PINPOINT)?.[1] ?? null };
  }
  return resolveUkCitationToLaw(ukCaseCitationForResolver(citation));
}
