import { strict as assert } from "node:assert";
import type { NextFunction, Request, Response } from "express";
import { describe, it } from "mocha";
import { linesToTranslate, mapCaseContent, mapGraphView, needsTranslation } from "../src/utils/case-content-translation";
import { recomputeFromStored, type StoredFactors } from "../src/utils/witness-recompute";
import { FACTOR_KEYS } from "../src/utils/witness-rubric";
import type { FactorAudit } from "../src/utils/witness-factor-resolve";
import { currentAppLanguage, runWithAppLanguage, withAppLanguage } from "../src/context/app-language";
import { krCaseAnalysisLanguage } from "../src/utils/case-analysis-language";

const factor = (answer: string | null): FactorAudit => ({ answer, by: answer ? "AI" : "NONE", confidence: null, quote: answer ? "\"I saw him leave at 6 p.m.\"" : null, quoteVerified: !!answer, documentName: answer ? "statement.pdf" : null });

/** A witness scored on a Korean case: the app's own sentences in Korean, plus the AI's next step for factor B. */
function koreanWitness() {
  const stored = {
    factors: Object.fromEntries(FACTOR_KEYS.map((k) => [k, factor(k === "A" ? "OWN" : null)])),
    earned: 0, assessable: 0, band: null, flags: [], insufficientReason: null, needs: [],
    aiNeeds: { B: "임대인에게 2026년 3월 2일자 문자 메시지를 요청하세요." },
    sponsoredDocumentCount: 1,
  } as unknown as StoredFactors;
  const aiFactors = recomputeFromStored(stored, null, false, "ko").aiFactors;
  return {
    id: "w1", name: "김민수", source: "AI", role: "임대인", summary: "보증금 반환을 거절했습니다.", sourceQuote: "보증금은 돌려줄 수 없습니다",
    statementReceived: false, aiCredibility: 40, factorOverrides: null, aiFactors,
    aiRationale: [{ text: "진술이 문서와 일치합니다.", source: "lease.pdf" }],
  };
}

function snapshot() {
  return {
    case: { id: "c1", caseName: "보증금 반환" },
    outlook: { id: "o1", band: "FAVORABLE", confidence: "MEDIUM", rationale: "임대인이 보증금 300만 원을 반환하지 않았습니다.", drivers: [{ label: "계약서에 반환 기한이 있습니다", direction: "HELPS" }] },
    findings: [
      { id: "f1", category: "KEY_ISSUE", label: "보증금 반환 의무", detail: "임대인이 입증 책임을 집니다", impact: 6, sourceLabel: "임대차계약서.pdf", lawyerEditedAt: null },
      { id: "f2", category: "LEGAL_ISSUE", label: "변호사가 고친 쟁점", detail: null, impact: 2, lawyerEditedAt: "2026-12-01T00:00:00.000Z" },
      { id: "f3", category: "STRENGTH", label: "Lease signed by both parties", detail: null, impact: 4, lawyerEditedAt: null },
    ],
    witnesses: [koreanWitness(), { id: "w2", name: "이영희", source: "MANUAL", role: "이웃", summary: "변호사가 입력함", aiFactors: null }],
    reconstruction: { narrative: "2025년 3월 1일 임차인이 입주했습니다.", narrativeCourt: null, narrativeOpposing: null, gaps: ["퇴거 당일의 사진이 없습니다."], narrativeEditedAt: null, scenes: null },
    reconstructionEvents: { events: [{ index: 1, date: "2025-03-01", proposition: "임차인이 입주했습니다", assertedBy: "임대차계약서", sourceRef: { docId: "d1", page: 1, quote: "입주일 2025. 3. 1." } }] },
    redTeamAssessment: null,
    damages: [],
    missingEvidence: [],
    timeline: [],
    risks: [],
    theories: [],
  };
}

describe("KR Terminal panes in the app's language (#962, #963)", () => {
  it("only lines in the other language are translated", () => {
    assert.equal(needsTranslation("보증금 반환 의무", "en"), true);
    assert.equal(needsTranslation("보증금 반환 의무", "ko"), false);
    assert.equal(needsTranslation("Lease signed by both parties", "en"), false);
    assert.equal(needsTranslation("2026-03-02", "en"), false);
  });

  it("asks for the AI-written lines, never names, file names, quotes or a lawyer's edits", () => {
    const lines = linesToTranslate(snapshot(), "en");
    for (const line of ["임대인이 보증금 300만 원을 반환하지 않았습니다.", "계약서에 반환 기한이 있습니다", "보증금 반환 의무", "임대인이 입증 책임을 집니다",
      "임대인", "보증금 반환을 거절했습니다.", "진술이 문서와 일치합니다.", "임대인에게 2026년 3월 2일자 문자 메시지를 요청하세요.",
      "2025년 3월 1일 임차인이 입주했습니다.", "퇴거 당일의 사진이 없습니다.", "임차인이 입주했습니다"]) {
      assert.ok(lines.includes(line), `missing ${line}`);
    }
    for (const line of ["김민수", "보증금은 돌려줄 수 없습니다", "임대차계약서.pdf", "변호사가 고친 쟁점", "이웃", "변호사가 입력함", "입주일 2025. 3. 1.", "보증금 반환", "임대차계약서"]) {
      assert.ok(!lines.includes(line), `asked for ${line}`);
    }
    // The app's own witness sentences are rebuilt in English, not sent to the AI.
    assert.ok(!lines.some((line) => line.startsWith("서류에 나타나지 않음") || line.startsWith("증인의 서명된")), "asked for a fixed sentence");
    assert.deepEqual(linesToTranslate(snapshot(), "ko").filter((line) => line === "Lease signed by both parties"), ["Lease signed by both parties"]);
  });

  it("shows the translations with the same ids, scores, sources and order, and keeps the originals for edits", () => {
    // As the service does: only lines with a saved translation change.
    const tr = (line: string) => (needsTranslation(line, "en") ? `EN(${line.length})` : line);
    const before = snapshot();
    const after = mapCaseContent(before, "en", tr);
    assert.deepEqual(after.findings.map((f) => [f.id, f.impact, f.sourceLabel]), before.findings.map((f) => [f.id, f.impact, f.sourceLabel]));
    assert.equal(after.findings[0]!.label, tr("보증금 반환 의무"));
    assert.deepEqual((after.findings[0] as { originalText?: unknown }).originalText, { label: "보증금 반환 의무", detail: "임대인이 입증 책임을 집니다" });
    // A lawyer's edit and a line already in English are shown as they are.
    assert.equal(after.findings[1]!.label, "변호사가 고친 쟁점");
    assert.equal(after.findings[2]!.label, "Lease signed by both parties");
    assert.equal(after.outlook.drivers[0]!.label, tr("계약서에 반환 기한이 있습니다"));
    assert.equal(after.reconstruction.gaps[0], tr("퇴거 당일의 사진이 없습니다."));
    assert.deepEqual((after.reconstruction as { originalText?: { gaps?: string[] } }).originalText?.gaps, ["퇴거 당일의 사진이 없습니다."]);
    assert.equal(after.reconstructionEvents.events[0]!.sourceRef.quote, "입주일 2025. 3. 1.");
    assert.equal(after.case.caseName, "보증금 반환");

    const [ai, manual] = after.witnesses as ReturnType<typeof koreanWitness>[];
    assert.equal(ai!.name, "김민수");
    assert.equal(ai!.sourceQuote, "보증금은 돌려줄 수 없습니다");
    assert.equal(ai!.aiCredibility, 40);
    assert.equal(manual!.role, "이웃");
    const needs = ai!.aiFactors.needs;
    const original = before.witnesses[0]!.aiFactors!.needs;
    assert.deepEqual(needs.map((n) => n.key), original.map((n) => n.key));
    assert.equal(needs[0]!.text, "Obtain the witness's signed statement, then mark it as received.");
    assert.equal(needs.find((n) => n.factor === "B")!.text, tr("임대인에게 2026년 3월 2일자 문자 메시지를 요청하세요."));
    assert.ok(needs.filter((n) => n.factor && n.factor !== "B").every((n) => !/[가-힣]/u.test(n.text) && !/[가-힣]/u.test(n.question ?? "")), "a fixed sentence stayed Korean");
  });

  it("puts an English witness's fixed sentences into Korean", () => {
    const stored = recomputeFromStored({ factors: Object.fromEntries(FACTOR_KEYS.map((k) => [k, factor(null)])), needs: [], sponsoredDocumentCount: 1 } as unknown as StoredFactors, null, false, "en").aiFactors;
    const after = mapCaseContent({ witnesses: [{ id: "w", source: "AI", aiFactors: stored, statementReceived: false }] }, "ko", (line) => line);
    const needs = (after.witnesses[0] as { aiFactors: StoredFactors }).aiFactors.needs;
    assert.equal(needs[0]!.text, "증인의 서명된 진술서를 받은 뒤 받음으로 표시하세요.");
  });

  it("shows the Witnesses and Legal Issues panes' graph view as the snapshot shows the same rows", () => {
    const tr = (line: string) => (needsTranslation(line, "en") ? `EN(${line.length})` : line);
    const before = snapshot();
    const [issue, edited] = [before.findings[0]!, before.findings[1]!];
    const view = {
      viewType: "witnesses",
      nodes: [
        { id: "n1", type: "WITNESS", refId: "w1", label: "김민수", staleAt: null, data: koreanWitness() as unknown as Record<string, unknown> },
        { id: "n2", type: "FINDING", refId: "f1", label: issue.label, staleAt: null, data: issue as Record<string, unknown> },
        { id: "n3", type: "FINDING", refId: "f2", label: edited.label, staleAt: null, data: edited as Record<string, unknown> },
        { id: "n4", type: "CLAIM", refId: "c1", label: "변호사의 청구", staleAt: null, data: { title: "변호사의 청구" } },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2", relationType: "SUPPORTS", metadata: {} }],
    };
    const after = mapGraphView(view, "en", tr);
    const fromSnapshot = mapCaseContent(before, "en", tr);
    assert.deepEqual(after.nodes[0]!.data, fromSnapshot.witnesses[0]);
    assert.equal(after.nodes[0]!.label, "김민수");
    assert.equal(after.nodes[1]!.label, tr("보증금 반환 의무"));
    assert.deepEqual(after.nodes[1]!.data, fromSnapshot.findings[0]);
    // A lawyer's edit and rows the snapshot doesn't translate are shown as they are.
    assert.equal(after.nodes[2]!.label, "변호사가 고친 쟁점");
    assert.deepEqual(after.nodes[3], view.nodes[3]);
    assert.deepEqual(after.edges, view.edges);
    assert.deepEqual(after.nodes.map((n) => n.id), view.nodes.map((n) => n.id));
  });

  it("leaves out keys the snapshot didn't have", () => {
    const after = mapCaseContent({ findings: [] }, "en", (line) => line);
    assert.deepEqual(Object.keys(after), ["findings"]);
  });
});

describe("AI runs write in the app's language (#963)", () => {
  it("a queued job runs in the language of the request that queued it", async () => {
    assert.equal(currentAppLanguage(), undefined);
    assert.equal(runWithAppLanguage("en", () => currentAppLanguage()), "en");
    assert.equal(runWithAppLanguage(undefined, () => currentAppLanguage()), undefined);
    const seen = await new Promise((resolve) => withAppLanguage({ headers: { "x-app-language": "ko-KR" } } as unknown as Request, {} as Response,
      (() => resolve(currentAppLanguage())) as NextFunction));
    assert.equal(seen, "ko");
  });

  it("a KR case follows the app's English or Korean, and other sites aren't touched", async () => {
    assert.equal(await runWithAppLanguage("en", () => krCaseAnalysisLanguage("c", "KR")), "en");
    assert.equal(await runWithAppLanguage("ko", () => krCaseAnalysisLanguage("c", "KR")), "ko");
    assert.equal(await runWithAppLanguage("en", () => krCaseAnalysisLanguage("c", "UK")), undefined);
    assert.equal(await runWithAppLanguage("en", () => krCaseAnalysisLanguage("c", "PH")), undefined);
  });
});
