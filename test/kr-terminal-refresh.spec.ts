import { randomUUID } from "node:crypto";
import { expect } from "chai";
import { describe, it } from "mocha";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import prisma from "../src/lib/prisma";
import errorHandler from "../src/middleware/error-handler.middleware";
import AiGenerationQueue from "../src/queues/ai-generation.queue";
import { runCasePostExtraction } from "../src/queues/case-post-extraction";
import caseRouter from "../src/routes/case.route";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import AudioOverviewSvc from "../src/services/audio-overview.service";
import CaseFindingAiSvc from "../src/services/case-finding-ai.service";
import CaseRefreshSvc from "../src/services/case-refresh.service";
import * as damagesJev from "../src/utils/damages-jev";
import * as legalIssueJev from "../src/utils/legal-issue-jev";
import * as reconstructionAudit from "../src/utils/reconstruction-event-assess";
import * as chatWonder from "../src/utils/chatWonder";
import { computeReadySetFingerprint } from "../src/utils/ready-set-fingerprint";
import * as witnessJev from "../src/utils/witness-rubric-jev";

const block = (name: string, value: unknown) => `[${name}]\n${JSON.stringify(value)}\n[/${name}]`;

describe("KR Terminal refresh of a synthetic older case (local Postgres)", () => {
  it("rebuilds analysis from unchanged READY documents and preserves the lawyer's edits", async () => {
    const restore: (() => void)[] = [];
    const patch = (target: object, key: string, replacement: unknown) => {
      const fields = target as Record<string, unknown>;
      const original = fields[key];
      fields[key] = replacement;
      restore.push(() => { fields[key] = original; });
    };
    const tenant = await prisma.tenant.upsert({ where: { code: "KR" }, update: {}, create: { code: "KR", name: "Korea" } });
    const handle = `kr-refresh-${randomUUID()}`;
    const lawyer = await prisma.user.create({ data: { email: `${handle}@example.test`, username: handle, role: "LAWYER", tenantId: tenant.id, extraAiAllowanceUsd: 1 } });
    const viewer = await prisma.user.create({ data: { email: `${handle}-viewer@example.test`, username: `${handle}-viewer`, role: "LAWYER", tenantId: tenant.id, extraAiAllowanceUsd: 1 } });
    const subject = await prisma.case.create({ data: { userId: lawyer.id, caseName: "합성 임대차 사례", language: "ko", findingsFormatVersion: 1, lastRefreshedAt: new Date("2026-10-01") } });
    const caseId = subject.id;
    try {
      const quote = "임대인은  보증금 1,000,000원을 받았다.";
      const name = "합성 계약서.pdf";
      const doc = await prisma.document.create({ data: { userId: lawyer.id, caseId, name, ragStatus: "READY" } });
      const chunkText = `2026-09-01\n${quote}`;
      const chunk = await prisma.caseDocumentChunk.create({ data: { caseDocumentId: doc.id, chunkIndex: 0, chunkText, charCount: chunkText.length, pageNumber: 2 } });
      const fingerprint = computeReadySetFingerprint([doc]);
      await prisma.case.update({ where: { id: caseId }, data: { readySetFingerprint: fingerprint } });
      const edited = await prisma.caseReconstruction.create({ data: { caseId, narrative: "변호사가 수정한 사실관계.", narrativeEditedAt: new Date("2026-10-02") } });
      const manual = await prisma.caseFinding.create({ data: { caseId, category: "LEGAL_ISSUE", label: "변호사가 추가한 쟁점" } });
      const timeline = await prisma.caseTimelineEvent.create({ data: { caseId, title: "변호사가 기록한 일정", createdBy: lawyer.id } });
      const aiDraft = await prisma.caseTheory.create({ data: { caseId, title: "이전 초안", thesis: "이전 진술" } });
      const lawyerTheory = await prisma.caseTheory.create({ data: { caseId, authorUserId: lawyer.id, title: "내 소송 이론", thesis: "변호사 진술" } });
      const lawyerWitness = await prisma.witness.create({ data: { caseId, name: "김가람", credibilityOverride: 73 } });

      patch(legalIssueJev, "isLegalIssueJevEnabled", () => false);
      patch(reconstructionAudit, "isJevReconstructionEnabled", () => false);
      patch(damagesJev, "vetDamageHeads", async (accepted: unknown[]) => ({ accepted, rejected: [] }));
      patch(witnessJev, "classifyWitnessWithJev", async () => { throw new Error("Synthetic fixture uses Chat Wonder witness factors"); });
      patch(AudioOverviewSvc, "generateForCase", async () => ({ skipped: true }));
      patch(chatWonder, "getChatWonderSessionId", async () => "synthetic-session");
      let providerCalls = 0;
      patch(chatWonder, "callChatWonderRest", async (prompt: string, _session: string, _grounding: unknown, tenant: string, opts: { replyLanguage?: string }) => {
        providerCalls++;
        expect(tenant).to.equal("KR");
        if (prompt.includes("[CONTRADICTIONS]")) return { response: block("CONTRADICTIONS", []) };
        expect(opts.replyLanguage).to.equal("ko");
        expect(prompt).to.include("[CASE_OUTLOOK]");
        return { response: block("CASE_OUTLOOK", { band: "UNCERTAIN", confidence: "LOW", rationale: "계약서만 있습니다.", drivers: [] }) };
      });
      patch(chatWonder, "streamChatWonderMessage", async (_session: string, prompt: string, _delta: unknown, _case: unknown, _grounding: unknown, _data: unknown, tenant: string, _caseData: unknown, _user: unknown, language?: string) => {
        providerCalls++;
        expect(tenant).to.equal("KR");
        const events = prompt.includes("[EVENTS]");
        if (!events) expect(language).to.equal("ko");
        let content: string;
        if (events) {
          content = block("EVENTS", [{ date: "2026-09-01", proposition: "임대인이 보증금을 받았다.", docId: doc.id, page: 2, quote }]);
        } else if (prompt.includes("[SCENES]")) {
          content = block("SCENES", [{
            action: "보증금을 받았다.",
            dialogue: [{ actor: "임대인", line: quote }, { actor: "임대인", line: "The landlord kept the money." }],
            sourceRefs: [
              { docId: doc.id, page: 2, quote },
              { docId: doc.id, page: 7, quote },
              { docId: doc.id, page: 2, quote: quote.replace("  ", " ") },
              { docId: "outside-case", page: 2, quote },
            ],
          }]);
        } else if (prompt.includes("[LEGAL_ISSUES]")) {
          content = [
            block("LEGAL_ISSUES", [{ label: "보증금 반환", sourceLabel: name }]),
            ...["WEAKNESSES", "STRENGTHS", "ATTACK_STRATEGY", "DEFENSE_STRATEGY"].map((tag) => block(tag, [])),
          ].join("\n");
        } else if (prompt.includes("[STRATEGY]")) {
          content = [
            block("STRATEGY", [{ label: "계약서 검토", sourceLabel: name }]),
            block("TODOS", []),
            block("DATES", [{ title: "보증금 지급", date: "2026-09-01", documentId: "D1", pageNumber: 2 }]),
          ].join("\n");
        } else if (prompt.includes("[MISSING_EVIDENCE]")) {
          content = block("MISSING_EVIDENCE", [{ label: "반환 내역", severity: "MODERATE" }]);
        } else if (prompt.includes("[THEORY_PROPOSAL]")) {
          expect(prompt).to.include("보증금 반환");
          content = block("THEORY_PROPOSAL", { title: "보증금 이론", thesis: "계약서를 근거로 반환을 주장합니다.", claims: [], assumptions: [], openQuestions: [] });
        } else if (prompt.includes("[MINDMAP]")) {
          content = block("MINDMAP", {
            id: "root", label: "임대차 분쟁", isRoot: true,
            children: [{ id: "keyFacts", label: "주요 사실", children: [{ id: "deposit", label: "보증금 지급", sources: [{ documentId: "D1", page: 2 }] }] }],
          });
        } else if (prompt.includes("Red Team Threat Assessment")) {
          content = "### 절차상 쟁점\n추가 자료가 필요합니다.";
        } else if (prompt.includes("pleaded claims")) {
          content = block("CLAIMS", []);
        } else if (prompt.includes("[WITNESSES]")) {
          content = block("WITNESSES", [{ name: "박하늘", role: "임대인", documentId: doc.id, quote }]);
        } else if (prompt.includes("[SCORES]")) {
          content = block("SCORES", [{ witnessId: lawyerWitness.id, reasons: [{ text: "계약서의 진술과 일치합니다." }] }]);
        } else if (prompt.includes("[DAMAGES]")) {
          content = block("DAMAGES", [{ kind: "DAMAGE", title: "보증금", amount: 1000000, documentId: "D1", quote }]);
        } else {
          throw new Error(`Unexpected synthetic prompt: ${prompt.slice(0, 160)}`);
        }
        return { content };
      });

      const jobs: { caseRefreshStartedAt: string; kind: string; caseId: string; userId: string }[] = [];
      patch(AiGenerationQueue, "enqueueLawyerAction", (job: typeof jobs[number]) => jobs.push(job));
      patch(AiGenerationQueue, "enqueue", (job: typeof jobs[number]) => jobs.push(job));
      const app = express().use("/api/my-cases", caseRouter).use(errorHandler);
      const refresh = () => request(app).post(`/api/my-cases/${caseId}/refresh`);
      const status = () => request(app).get(`/api/my-cases/${caseId}/ai-jobs/caseRefresh`);
      const auth = (userId: string) => `Bearer ${jwt.sign({ userId }, ACCESS_TOKEN_SECRET)}`;
      const lawyerAuth = auth(lawyer.id);

      await refresh().expect(401);
      await refresh().set("Authorization", auth(viewer.id)).expect(404);
      await prisma.caseAccess.create({ data: { caseId, userId: viewer.id, permission: "VIEW" } });
      await prisma.consent.create({ data: { userId: lawyer.id, purpose: "AI_PROCESSING", version: "fixture", source: "settings", grantedAt: new Date(), withdrawnAt: new Date() } });
      const noConsent = await refresh().set("Authorization", lawyerAuth).expect(403);
      expect(noConsent.body).to.include({ code: "CONSENT_REQUIRED", purpose: "AI_PROCESSING" });
      const readOnly = await refresh().set("Authorization", auth(viewer.id)).set("X-Organization-Id", `user:${lawyer.id}`).expect(403);
      expect(readOnly.body.code).to.equal("SHARE_READ_ONLY");
      expect(await AiGenerationLockSvc.getStatus(caseId, "caseRefresh")).to.equal(null);
      expect(providerCalls).to.equal(0);

      await CaseFindingAiSvc.scheduleIfOutdated({ id: caseId, userId: lawyer.id, findingsFormatVersion: subject.findingsFormatVersion });
      expect(jobs).to.have.length(0);
      await prisma.consent.updateMany({ where: { userId: lawyer.id }, data: { withdrawnAt: null } });
      const queued = await refresh().set("Authorization", lawyerAuth).expect(202);
      expect(queued.body).to.include({ kind: "caseRefresh", status: "IN_PROGRESS" });
      expect(jobs).to.have.length(1);
      expect(jobs[0]).to.include({ kind: "caseRefresh", caseId, userId: lawyer.id });
      expect(jobs[0].caseRefreshStartedAt).to.equal(queued.body.startedAt);
      await CaseRefreshSvc.runQueued(jobs[0].caseId, jobs[0].userId, "manual", jobs[0].caseRefreshStartedAt);

      const completed = await status().set("Authorization", lawyerAuth).expect(200);
      expect(completed.body).to.include({ status: "DONE" });
      expect(completed.body.refreshOutcome, JSON.stringify(completed.body.refreshOutcome)).to.include({ partial: false });
      const snapshot = await request(app).get(`/api/my-cases/${caseId}/snapshot`).set("Authorization", lawyerAuth).expect(200);
      expect(snapshot.body.outlook).to.include({ rationale: "계약서만 있습니다." });
      expect(snapshot.body.caseMindMap).to.include({ documentCount: 1, isStale: false });
      expect(await prisma.caseFinding.findUnique({ where: { id: manual.id } })).to.include({ label: manual.label });
      expect(await prisma.caseFinding.findFirst({ where: { caseId, label: "보증금 반환" } })).not.to.equal(null);
      expect(await prisma.caseOutlook.findFirst({ where: { caseId } })).to.include({ rationale: "계약서만 있습니다." });
      expect(await prisma.caseMissingEvidence.findFirst({ where: { caseId } })).to.include({ label: "반환 내역" });
      expect(await prisma.caseTheory.findUnique({ where: { id: aiDraft.id } })).to.include({ title: "보증금 이론" });
      expect(await prisma.caseTheory.findUnique({ where: { id: lawyerTheory.id } })).to.include({ title: lawyerTheory.title });
      expect(await prisma.caseTimelineEvent.findUnique({ where: { id: timeline.id } })).to.include({ title: timeline.title });
      expect(await prisma.caseTimelineEvent.findFirst({ where: { caseId, title: "보증금 지급" } })).to.include({ documentId: doc.id, pageNumber: 2 });
      const reconstruction = await prisma.caseReconstruction.findUniqueOrThrow({ where: { caseId } });
      expect(reconstruction).to.include({ id: edited.id, narrative: edited.narrative });
      expect(reconstruction.scenes).to.deep.include({
        index: 0, time: "", location: "", actors: [], action: "보증금을 받았다.", confidence: "medium",
        dialogue: [{ actor: "임대인", line: quote }], unresolved: [],
        sourceRefs: [{ docId: doc.id, page: 2, quote, verified: true }],
      });
      const events = await prisma.caseReconstructionEvents.findUniqueOrThrow({ where: { caseId } });
      expect(events.events).to.have.length(1);
      expect((events.events as { sourceRef?: unknown }[])[0].sourceRef).to.include({ docId: doc.id, page: 2 });
      expect(await prisma.caseMindMap.count({ where: { caseId } })).to.equal(1);
      expect(await prisma.redTeamAssessment.findFirst({ where: { caseId } })).to.include({ content: "### 절차상 쟁점\n추가 자료가 필요합니다." });
      expect(await prisma.witness.findFirst({ where: { caseId, name: "박하늘" } })).to.include({ sourceDocumentId: doc.id, sourceQuote: quote });
      const scored = await prisma.witness.findUniqueOrThrow({ where: { id: lawyerWitness.id } });
      expect(scored.credibilityOverride).to.equal(73);
      expect(scored.aiRationale).to.deep.equal([{ text: "계약서의 진술과 일치합니다.", source: null }]);
      expect(await prisma.damageClaim.findFirst({ where: { caseId, title: "보증금" } })).to.include({ amount: 1000000, sourceQuote: quote });
      const refreshedCase = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
      expect(refreshedCase.readySetFingerprint).to.equal(fingerprint);
      expect(refreshedCase.lastRefreshedAt?.getTime()).to.be.greaterThan(subject.lastRefreshedAt!.getTime());
      const documents = await prisma.document.findMany({ where: { caseId } });
      expect(documents).to.have.length(1);
      expect(documents[0]).to.include({ id: doc.id, ragStatus: "READY", name });
      expect(await prisma.caseDocumentChunk.findUnique({ where: { id: chunk.id } })).to.deep.equal(chunk);
      const callsAfterManualRun = providerCalls;
      await runCasePostExtraction(caseId, lawyer.id);
      await runCasePostExtraction(caseId, lawyer.id);
      await CaseFindingAiSvc.scheduleIfOutdated({ id: caseId, userId: lawyer.id, findingsFormatVersion: 1 });
      expect(providerCalls).to.equal(callsAfterManualRun);
      expect(jobs).to.have.length(1);
    } finally {
      restore.reverse().forEach((undo) => undo());
      await prisma.aiGenerationJob.deleteMany({ where: { subjectId: caseId } });
      await prisma.case.delete({ where: { id: caseId } });
      await prisma.user.deleteMany({ where: { id: { in: [lawyer.id, viewer.id] } } });
    }
  });
});
