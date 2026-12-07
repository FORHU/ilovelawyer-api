import LawRepo from "../../../repositories/law.repository";
import HttpError from "../../../utils/http-error";
import { callKoreanLawTool, isNotFound, KoreanLawMcpUnavailableError } from "../../../utils/korean-law-mcp";
import { krLawUrl, krPrecedentUrl } from "./kr-law-vocab";
import {
  cleanBatchArticles,
  decisionHitToCreateInput,
  lawHitToCreateInput,
  parseDecisionSearch,
  parseDecisionText,
  parseLawSearch,
  parseLawToc,
} from "./kr-law-parsers";

export type KrAuthorityVerification =
  | { status: "UNVERIFIED" | "UNAVAILABLE" }
  | {
      status: "VERIFIED";
      provider: "korean-law-mcp";
      providerId: string;
      kind: "STATUTE" | "CASE";
      lawId: string;
      title: string;
      url: string;
      passageRef: string;
      version: string | null;
      effectiveOn: string | null;
      decidedOn: string | null;
      court: string | null;
    };

export type KrAuthorityLookup = {
  verification: KrAuthorityVerification;
  passage: string | null;
};

const unverified: KrAuthorityLookup = { verification: { status: "UNVERIFIED" }, passage: null };
const unavailable: KrAuthorityLookup = { verification: { status: "UNAVAILABLE" }, passage: null };
const SEARCH_LIMIT = 20;

// Accept one complete identifier. A citation field can also contain private narrative, multiple
// authorities, or model links. Never send any of that to the public lookup.
function parseReference(raw: string) {
  const reference = raw.normalize("NFC").trim().replace(/[ \t]+/g, " ");
  const statute = reference.match(/^(?:「([가-힣0-9·ㆍ ]{1,70}법(?:률| 시행령| 시행규칙)?)」|([가-힣0-9·ㆍ ]{1,70}법(?:률| 시행령| 시행규칙)?)) ?(제[1-9]\d{0,3}조(?:의[1-9]\d{0,2})?)(?: \((?:MST ([1-9]\d{0,11})|시행 (\d{8}))\))?$/u);
  if (statute) {
    return { kind: "STATUTE" as const, title: (statute[1] ?? statute[2]).trim(), article: statute[3], mst: statute[4], effectiveOn: statute[5] };
  }
  const decision = reference.match(/^(?:([가-힣]{1,24}법원) )?(?:(\d{4})[.-] ?(\d{1,2})[.-] ?(\d{1,2})[.]? (?:선고 )?)?(\d{4}[가-힣]{1,4}[1-9]\d{0,7})(?: 판결| 결정)?$/u);
  if (!decision) return null;
  return {
    kind: "CASE" as const,
    caseNumber: decision[5],
    court: decision[1],
    decidedOn: decision[2] ? `${decision[2]}${decision[3].padStart(2, "0")}${decision[4].padStart(2, "0")}` : undefined,
  };
}

type StatuteReference = Extract<NonNullable<ReturnType<typeof parseReference>>, { kind: "STATUTE" }>;
type DecisionReference = Extract<NonNullable<ReturnType<typeof parseReference>>, { kind: "CASE" }>;

async function storeLaw(build: (tenantId: string) => Parameters<typeof LawRepo.createMany>[0][number]) {
  const tenantId = await LawRepo.resolveKrTenantId();
  const input = build(tenantId);
  await LawRepo.createMany([input]);
  const [law] = await LawRepo.findByJurisSourceIds([input.jurisSourceId]);
  if (!law || law.tenantId !== tenantId || law.category !== input.category) {
    throw new Error("Korean authority could not be linked to its Library record");
  }
  return law.id;
}

async function lookupStatute(reference: StatuteReference, call: typeof callKoreanLawTool): Promise<KrAuthorityLookup> {
  let mst = reference.mst;
  let searchHit;
  if (!mst) {
    const search = await call("search_law", { query: reference.title, display: SEARCH_LIMIT });
    if (isNotFound(search)) return unverified;
    const hits = parseLawSearch(search);
    if (!hits.length && !/총\s*0\s*건/.test(search)) return unavailable;
    const matches = hits.filter((hit) =>
      hit.title === reference.title &&
      (reference.effectiveOn ? hit.effectiveOn === reference.effectiveOn : hit.status === "현행"),
    );
    if (matches.length !== 1 || !/^[1-9]\d{0,11}$/.test(matches[0].mst)) return unverified;
    [searchHit] = matches;
    mst = searchHit.mst;
  }

  const tocText = await call("get_law_text", { mst });
  if (isNotFound(tocText)) return unverified;
  const toc = parseLawToc(tocText);
  if (!toc.title || !toc.effectiveOn || !toc.articles.length) return unavailable;
  const requiredEffectiveOn = reference.effectiveOn ?? searchHit?.effectiveOn;
  if (toc.title !== reference.title || (requiredEffectiveOn && toc.effectiveOn !== requiredEffectiveOn)) return unverified;
  if (!toc.articles.some((entry) => entry.jo === reference.article)) return unverified;

  // The same version and single-article API the Library uses to read statutes.
  const text = await call("execute_tool", { tool_name: "get_batch_articles", params: { mst, articles: [reference.article] } });
  if (isNotFound(text)) return unverified;
  if (text.replace(/\r/g, "").split("\n")[0]?.trim() !== toc.title) return unavailable;
  const passage = cleanBatchArticles(text, toc.title);
  const headings = [...passage.matchAll(/^ *(제\d+조(?:의\d+)?)(?=[\s(]|$)/gm)];
  if (headings.length !== 1 || headings[0].index !== 0 || headings[0][1] !== reference.article) return unverified;
  if (passage.split("\n").length < 2 && !/^제\d+조(?:의\d+)?\([^)\n]+\)\s+\S/.test(passage)) return unavailable;

  const hit = {
    title: toc.title,
    mst,
    lawId: searchHit?.lawId ?? "",
    kind: searchHit?.kind ?? null,
    status: searchHit?.status ?? null,
    promulgatedOn: toc.promulgatedOn,
    effectiveOn: toc.effectiveOn,
  };
  const lawId = await storeLaw((tenantId) => lawHitToCreateInput(hit, tenantId));
  return {
    verification: {
      status: "VERIFIED", provider: "korean-law-mcp", providerId: mst, kind: "STATUTE", lawId,
      title: toc.title, url: krLawUrl(mst), passageRef: reference.article, version: mst,
      effectiveOn: toc.effectiveOn, decidedOn: null, court: null,
    },
    passage,
  };
}

async function lookupDecision(reference: DecisionReference, call: typeof callKoreanLawTool): Promise<KrAuthorityLookup> {
  const search = await call("search_decisions", { domain: "precedent", query: reference.caseNumber, display: SEARCH_LIMIT, page: 1 });
  if (isNotFound(search)) return unverified;
  const { hits, total } = parseDecisionSearch(search);
  if (!hits.length && !/총\s*0\s*건/.test(search)) return unavailable;
  const exact = hits.filter((hit) => hit.caseNumber === reference.caseNumber &&
    (!reference.court || hit.court === reference.court) && (!reference.decidedOn || hit.decidedOn === reference.decidedOn));
  if (exact.length !== 1 || total > hits.length) return unverified;
  const [hit] = exact;

  const detail = await call("get_decision_text", { domain: "precedent", id: hit.id, full: true });
  if (isNotFound(detail)) return unverified;
  const decision = parseDecisionText(detail);
  if (!decision.caseNumber || !decision.court || !decision.title) return unavailable;
  if (decision.caseNumber !== reference.caseNumber || decision.court !== hit.court || decision.decidedOn !== hit.decidedOn) return unverified;

  const lawId = await storeLaw((tenantId) => decisionHitToCreateInput(hit, tenantId));
  return {
    verification: {
      status: "VERIFIED", provider: "korean-law-mcp", providerId: hit.id, kind: "CASE", lawId,
      title: decision.title, url: krPrecedentUrl(hit.id), passageRef: reference.caseNumber, version: null,
      effectiveOn: null, decidedOn: decision.decidedOn, court: decision.court,
    },
    passage: decision.fullText,
  };
}

export async function lookupKrAuthority(raw: string | null | undefined, call = callKoreanLawTool): Promise<KrAuthorityLookup> {
  const reference = raw ? parseReference(raw) : null;
  if (!reference) return unverified;
  try {
    return await (reference.kind === "STATUTE" ? lookupStatute(reference, call) : lookupDecision(reference, call));
  } catch (error) {
    if (error instanceof KoreanLawMcpUnavailableError || (error instanceof HttpError && error.statusCode === 502)) return unavailable;
    throw error;
  }
}

/** JSON columns are application-owned and nullable on old rows. */
export function savedKrAuthority(value: unknown): Extract<KrAuthorityVerification, { status: "VERIFIED" }> | null {
  const verification = value as KrAuthorityVerification | null | undefined;
  return verification?.status === "VERIFIED" && verification.provider === "korean-law-mcp" ? verification : null;
}
