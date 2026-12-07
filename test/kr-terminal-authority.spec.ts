import { randomUUID } from "crypto";
import { expect } from "chai";
import jwt from "jsonwebtoken";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";
import request from "supertest";
import app from "../src/app";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import prisma from "../src/lib/prisma";
import CitationGroundSvc from "../src/services/citation-ground.service";
import * as chatWonder from "../src/utils/chatWonder";

const title = "가상근로법";
const article = "제23조의2";
const reference = `「${title}」 ${article}`;
const quote = "사용자는 가상근로자에게 서면으로 통지한다.";
const caseNumber = "2012다12345";
const decisionQuote = "이 사건 청구는 이유 없다.";
const mst = "901234";
const precedentId = "987654";
const lawSearch = `검색 결과 (총 1건):\n1. ${title} [현행]\n   - 법령ID: 123456\n   - MST: ${mst}\n   - 공포일: 20260101 / 시행일: 20260301\n   - 구분: 법률\n`;
const toc = `법령명: ${title}\n공포일: 20260101\n시행일: 20260301\n\n목차\n\n제23조 일반 규정\n${article} 서면 통지\n`;
const batch = `${title}\n${article} 서면 통지\n${article}(서면 통지)\n① ${quote}\n② 다만 예외가 적용되는 경우는 제외한다.`;
const decisionSearch = `검색 결과 (총 1건):\n[${precedentId}] 가상 손해배상 결정\n  사건번호: ${caseNumber}\n  법원: 대법원\n  선고일: 20120301\n  판결유형: 판결\n`;
const decisionText = `=== 가상 손해배상 결정 ===\n\n기본 정보:\n  사건번호: ${caseNumber}\n  법원: 대법원\n  선고일: 20120301\n\n전문:\n【이유】\n${decisionQuote}\n`;
const originalFetch = global.fetch;
const originalSession = chatWonder.getChatWonderSessionId;
const originalStream = chatWonder.streamChatWonderMessage;
const chat = chatWonder as { -readonly [K in keyof typeof chatWonder]: typeof chatWonder[K] };

describe("Korean Terminal authority and grounds", () => {
  const krUser = randomUUID();
  const phUser = randomUUID();
  const ukUser = randomUUID();
  const guest = randomUUID();
  const caseId = randomUUID();
  const phCase = randomUUID();
  const ukCase = randomUUID();
  const requests: { name: string; arguments: Record<string, unknown> }[] = [];
  const prompts: { text: string; tenant: unknown }[] = [];
  let failProvider = false;
  let articleReply = batch;
  let decisionReply = decisionText;
  let searchReply = decisionSearch;
  let output = "";
  let duringMapping: (() => Promise<void>) | undefined;
  const auth = (id: string) => `Bearer ${jwt.sign({ userId: id }, ACCESS_TOKEN_SECRET)}`;
  const url = (path: string, id = caseId) => `/api/my-cases/${id}/${path}`;
  const check = (body: Record<string, unknown>, id = caseId, userId = krUser) =>
    request(app).post(url("citations", id)).set("Authorization", auth(userId)).send(body);

  before(async () => {
    for (const [user, code, id] of [[krUser, "KR", caseId], [phUser, "PH", phCase], [ukUser, "UK", ukCase], [guest, "KR", ""]]) {
      const tenant = await prisma.tenant.upsert({ where: { code }, create: { code, name: code }, update: {} });
      await prisma.user.create({ data: {
        id: user, email: `${user}@example.test`, username: user, tenantId: tenant.id, role: "LAWYER", extraAiAllowanceUsd: 1,
      } });
      if (id) await prisma.case.create({ data: { id, userId: user, caseName: "Private synthetic case" } });
    }
    await prisma.caseAccess.create({ data: { caseId, userId: guest, permission: "VIEW" } });
  });

  beforeEach(() => {
    requests.length = 0;
    prompts.length = 0;
    failProvider = false;
    articleReply = batch;
    decisionReply = decisionText;
    searchReply = decisionSearch;
    output = "";
    duringMapping = undefined;
    global.fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).params);
      const { name } = requests[requests.length - 1];
      if (failProvider) throw new DOMException("fixture timeout", "TimeoutError");
      const texts: Record<string, string> = { search_law: lawSearch, get_law_text: toc, execute_tool: articleReply, search_decisions: searchReply, get_decision_text: decisionReply };
      if (!Object.prototype.hasOwnProperty.call(texts, name)) throw new Error("Unexpected public lookup");
      return new Response(JSON.stringify({ result: { content: [{ text: texts[name] }] } }));
    };
    chat.getChatWonderSessionId = async () => "fixture-session";
    chat.streamChatWonderMessage = async (_session, text, _onChunk, _document, _grounding, _case, tenant) => {
      prompts.push({ text, tenant });
      await duringMapping?.();
      return { content: output, relatedCases: [], researchSteps: [], inlinedCaseDocumentIds: [] };
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    chat.getChatWonderSessionId = originalSession;
    chat.streamChatWonderMessage = originalStream;
  });

  after(async () => {
    await prisma.aiGenerationJob.deleteMany({ where: { subjectId: { in: [caseId, phCase, ukCase] } } });
    await prisma.case.deleteMany({ where: { id: { in: [caseId, phCase, ukCase] } } });
    await prisma.user.deleteMany({ where: { id: { in: [krUser, phUser, ukUser, guest] } } });
    await prisma.law.deleteMany({ where: { jurisSourceId: { in: [`kr:law:${mst}`, `kr:prec:${precedentId}`] } } });
  });

  it("checks an exact statute article and returned version, independently of the manual reference and link", async () => {
    const result = await check({ citedReference: reference, quotedText: quote, sourceUrl: "https://example.test/manual" });
    expect(result.status, JSON.stringify(result.body)).to.equal(201);
    expect(result.body).to.include({ status: "VALID", officialTextSource: "KR_LIBRARY", officialTextRef: article, sourceUrl: "https://example.test/manual" });
    expect(result.body.krAuthority).to.include({ status: "VERIFIED", provider: "korean-law-mcp", providerId: mst, kind: "STATUTE", title, version: mst, effectiveOn: "20260301" });
    expect(result.body.resolvedAuthority.jurisUrl).to.equal(`https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=${mst}`);
    expect(requests).to.deep.equal([
      { name: "search_law", arguments: { query: title, display: 20 } },
      { name: "get_law_text", arguments: { mst } },
      { name: "execute_tool", arguments: { tool_name: "get_batch_articles", params: { mst, articles: [article] } } },
    ]);
  });

  it("confirms an exact case page while rejecting an unsupported quote and mismatched or ambiguous case numbers", async () => {
    const citedReference = `대법원 2012. 3. 1. 선고 ${caseNumber} 판결`;
    const result = await check({ citedReference, quotedText: `${decisionQuote} 비공개 문구` });
    expect(result.status).to.equal(201);
    expect(result.body.status).to.equal("INVALID");
    expect(result.body.krAuthority).to.include({ status: "VERIFIED", kind: "CASE", providerId: precedentId, passageRef: caseNumber, court: "대법원", decidedOn: "20120301" });
    expect(requests.map((r) => r.arguments)).to.deep.equal([
      { domain: "precedent", query: caseNumber, display: 20, page: 1 },
      { domain: "precedent", id: precedentId, full: true },
    ]);

    decisionReply = decisionText.split("\n전문:")[0];
    const onlyPage = await check({ citedReference, quotedText: decisionQuote });
    expect(onlyPage.body.krAuthority.status).to.equal("VERIFIED");
    expect(onlyPage.body).to.include({ status: "UNVERIFIED", officialText: null });

    decisionReply = decisionText.replace(caseNumber, "2012다12346");
    expect((await check({ citedReference, quotedText: decisionQuote })).body.krAuthority.status).to.equal("UNVERIFIED");
    searchReply = `${decisionSearch.replace("총 1건", "총 2건")}${decisionSearch.slice(decisionSearch.indexOf(`[${precedentId}]`)).replace(precedentId, "987655")}`;
    expect((await check({ citedReference, quotedText: decisionQuote })).body.krAuthority.status).to.equal("UNVERIFIED");
  });

  it("preserves manual text and verified results through a timeout, and distinguishes provider unavailability", async () => {
    const result = await check({ citedReference: `${title} ${article} (MST ${mst})`, quotedText: quote, officialText: "Lawyer's private excerpt" });
    expect(result.status).to.equal(201);
    expect(result.body).to.include({ status: "VALID", officialTextSource: "LAWYER", officialText: "Lawyer's private excerpt" });
    failProvider = true;
    const update = await request(app).patch(url(`citations/${result.body.id}`)).set("Authorization", auth(krUser)).send({ sourceUrl: "https://example.test/edited" });
    expect(update.status, JSON.stringify(update.body)).to.equal(200);
    expect(update.body).to.include({ status: "VALID", officialText: result.body.officialText, resolvedLawId: result.body.resolvedLawId });
    expect(update.body.krAuthority).to.include({ status: "VERIFIED", lastAttempt: "UNAVAILABLE" });

    const pending = await check({ citedReference: reference, quotedText: quote, officialText: quote });
    expect(pending.body).to.include({ status: "UNVERIFIED", officialText: quote, resolvedLawId: null });
    expect(pending.body.krAuthority).to.deep.equal({ status: "UNAVAILABLE" });

    const old = await prisma.citationCheck.create({ data: { caseId, citedReference: reference, quotedText: quote, officialText: quote } });
    const oldEdit = await request(app).patch(url(`citations/${old.id}`)).set("Authorization", auth(krUser)).send({ sourceUrl: "https://example.test/legacy" });
    expect(oldEdit.status).to.equal(200);
    expect(oldEdit.body).to.include({ officialText: quote, officialTextSource: null, status: "UNVERIFIED" });
  });

  it("rejects an unsupported date or article and keeps unstructured case content out of the adapter", async () => {
    const freeText = `Private memo about ${reference}\n${quote}`;
    expect((await check({ citedReference: freeText, quotedText: quote, officialText: quote })).body.krAuthority.status).to.equal("UNVERIFIED");
    expect(requests).to.be.empty;
    expect((await check({ citedReference: `${title} ${article} (시행 20260101)`, quotedText: quote })).body.krAuthority.status).to.equal("UNVERIFIED");
    articleReply = batch.split(article).join("제23조");
    expect((await check({ citedReference: reference, quotedText: quote })).body.krAuthority.status).to.equal("UNVERIFIED");
  });

  it("reuses only a case-linked exact authority and serves verified Korean source pages", async () => {
    const checked = await check({ citedReference: reference, quotedText: quote });
    requests.length = 0;
    failProvider = true;
    const saved = await request(app).post(url("authorities")).set("Authorization", auth(krUser))
      .send({ kind: "STATUTE", stance: "STATUTE", title: "Lawyer's title", citation: reference, rationale: "Manual rationale" });
    expect(saved.status, JSON.stringify(saved.body)).to.equal(201);
    expect(saved.body).to.include({ resolvedLawId: checked.body.resolvedLawId, title: "Lawyer's title", rationale: "Manual rationale" });
    expect(saved.body.krAuthority.status).to.equal("VERIFIED");
    expect(requests).to.be.empty;
    const seed = await request(app).get(url("citation-map")).set("Authorization", auth(guest)).set("X-Organization-Id", `user:${krUser}`);
    expect(seed.status, JSON.stringify(seed.body)).to.equal(200);
    expect(seed.body.citations.find((c: { id: string }) => c.id === checked.body.id).resolved.libraryHref).to.include("?category=kr-legislation");
    expect(requests).to.be.empty;
  });

  it("returns unavailable or unverified from Korean source analysis and links only to the exact official source", async () => {
    const analyze = (keyword: string) => request(app).post("/api/legal-source-analysis").set("Authorization", auth(krUser)).send({ keyword });
    expect((await analyze("Case memo with no exact citation")).status).to.equal(404);
    expect(requests).to.be.empty;
    failProvider = true;
    expect((await analyze(reference)).body.code).to.equal("KR_AUTHORITY_UNAVAILABLE");
    failProvider = false;
    const source = await analyze(reference);
    expect(source.status, JSON.stringify(source.body)).to.equal(200);
    expect(source.body.text_content).to.include(quote);
    expect(source.body.krAuthority.status).to.equal("VERIFIED");
  });

  it("denies unscoped and view-only writes across KR, PH and UK before creating a job or spending", async () => {
    for (const [owner, id] of [[krUser, caseId], [phUser, phCase], [ukUser, ukCase]]) {
      if (owner !== krUser) {
        await prisma.caseAccess.create({ data: { userId: guest, caseId: id, permission: "VIEW" } });
      }
      const map = (userId: string) => request(app).post(url("citation-grounds/map", id))
        .set("Authorization", auth(userId)).set("X-Organization-Id", `user:${owner}`);
      expect((await map(guest)).status).to.equal(403);
      expect((await map(owner === phUser ? ukUser : phUser)).status).to.equal(403);
    }
    expect(await prisma.aiGenerationJob.count({ where: { kind: "citationGrounds", subjectId: { in: [caseId, phCase, ukCase] } } })).to.equal(0);
    expect(requests).to.be.empty;
    expect(prompts).to.be.empty;
  });

  it("maps claim support separately, preserves manual links and aborts stale or fabricated results", async () => {
    const checked = await check({ citedReference: reference, quotedText: quote });
    const wrong = await check({ citedReference: reference, quotedText: "비공개 확인되지 않은 인용문" });
    const claim = await prisma.caseClaim.create({ data: { caseId, title: "Claim for notice" } });
    const other = await prisma.caseClaim.create({ data: { caseId: phCase, title: "Out-of-scope claim" } });
    const manual = await CitationGroundSvc.createManual(caseId, krUser, { citationCheckId: wrong.body.id, claimId: claim.id, role: "SUBSTANTIVE" });
    const reply = (citationId: string, claimId: string) => `[GROUNDS]\n${JSON.stringify([{ citationId, claimId, role: "PROCEDURAL", reason: "The rule requires notice." }])}\n[/GROUNDS]`;
    const run = async () => {
      await CitationGroundSvc.beginQueuedMap(caseId, krUser);
      return CitationGroundSvc.runQueuedMap(caseId, krUser);
    };

    output = reply(checked.body.id, claim.id);
    await CitationGroundSvc.beginQueuedMap(caseId, krUser);
    const job = await prisma.aiGenerationJob.findUniqueOrThrow({ where: { subjectId_kind: { subjectId: caseId, kind: "citationGrounds" } } });
    await CitationGroundSvc.runQueuedMap(caseId, krUser, "KR", new Date(job.startedAt.getTime() - 1).toISOString());
    expect(prompts).to.be.empty;
    try {
      await CitationGroundSvc.beginQueuedMap(caseId, krUser);
      expect.fail("A second mapping request should be refused");
    } catch (error) {
      expect(error).to.have.property("statusCode", 409);
    }
    await Promise.all([CitationGroundSvc.runQueuedMap(caseId, krUser), CitationGroundSvc.runQueuedMap(caseId, krUser)]);
    expect(prompts).to.have.length(1);
    expect(prompts[0]).to.deep.include({ tenant: "KR" });
    expect(prompts[0].text).to.include("the Republic of Korea").and.include("source context").and.include(checked.body.id);
    expect(prompts[0].text).not.to.include(wrong.body.id).and.not.to.include(other.id);
    const saved = await prisma.citationGround.findFirstOrThrow({ where: { caseId, source: "AI" } });
    expect(saved).to.include({ role: "PROCEDURAL", citationCheckId: checked.body.id, claimId: claim.id });

    output = reply(checked.body.id, other.id);
    try {
      await run();
      expect.fail("Fabricated claim should fail the run");
    } catch (error) {
      expect(error).to.have.property("statusCode", 502);
    }
    output = reply(checked.body.id, claim.id);
    duringMapping = async () => { await prisma.caseClaim.update({ where: { id: claim.id }, data: { title: "Edited claim during mapping" } }); };
    try {
      await run();
      expect.fail("Edited claim should make the result stale");
    } catch (error) {
      expect(error).to.have.property("statusCode", 409);
    }
    expect(await prisma.citationGround.count({ where: { id: { in: [manual.id, saved.id] } } })).to.equal(2);
  });

  it("does not use the model when consent is withdrawn between queueing and running", async () => {
    const checked = await check({ citedReference: reference, quotedText: quote });
    expect(checked.body.status).to.equal("VALID");
    await prisma.caseClaim.create({ data: { caseId, title: "Consent fixture claim" } });
    await CitationGroundSvc.beginQueuedMap(caseId, krUser);
    await prisma.consent.create({ data: {
      userId: krUser, purpose: "AI_PROCESSING", version: "synthetic", source: "settings",
      grantedAt: new Date(), withdrawnAt: new Date(),
    } });
    try {
      await CitationGroundSvc.runQueuedMap(caseId, krUser);
      expect.fail("Worker should refuse revoked consent");
    } catch (error) {
      expect(error).to.have.property("code", "CONSENT_REQUIRED");
    } finally {
      await prisma.consent.delete({ where: { userId_purpose: { userId: krUser, purpose: "AI_PROCESSING" } } });
    }
    expect(prompts).to.be.empty;
  });

  it("leaves a replacement mapping job in progress when a superseded worker returns", async () => {
    const checked = await check({ citedReference: reference, quotedText: quote });
    expect(checked.body.status).to.equal("VALID");
    const claim = await prisma.caseClaim.create({ data: { caseId, title: "Replacement mapping fixture claim" } });
    const where = { subjectId_kind: { subjectId: caseId, kind: "citationGrounds" } };
    await CitationGroundSvc.beginQueuedMap(caseId, krUser);
    const original = await prisma.aiGenerationJob.findUniqueOrThrow({ where });
    const replacementStartedAt = new Date(original.startedAt.getTime() + 1000);
    output = `[GROUNDS]\n${JSON.stringify([{ citationId: checked.body.id, claimId: claim.id, role: "PROCEDURAL", reason: "The rule requires notice." }])}\n[/GROUNDS]`;
    duringMapping = async () => {
      await prisma.aiGenerationJob.update({
        where,
        data: { startedAt: replacementStartedAt, stage: null, heartbeatAt: null },
      });
    };

    try {
      await CitationGroundSvc.runQueuedMap(caseId, krUser, "KR", original.startedAt.toISOString());
      expect.fail("A superseded mapping must fail");
    } catch (error) {
      expect(error).to.have.property("statusCode", 409);
    }
    const replacement = await prisma.aiGenerationJob.findUniqueOrThrow({ where });
    expect(replacement).to.include({ status: "IN_PROGRESS", error: null, finishedAt: null });
    expect(replacement.startedAt).to.deep.equal(replacementStartedAt);
    expect(await prisma.citationGround.count({ where: { citationCheckId: checked.body.id } })).to.equal(0);
  });
});
