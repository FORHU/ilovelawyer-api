// Replays signed HTTP and versioned-copy checks against disposable fixture lanes.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { randomUUID, createHash } = require("node:crypto");
const { prisma, aws, s3, Bucket, manifestFile } = require("./serve.cjs");
const request = require("supertest");
const app = require("../../../src/app").default;
const Copy = require("../../../src/services/case-copy.service").default;
const f = JSON.parse(readFileSync(manifestFile));
async function login(name, native = false) {
  const [tenant, kind] = name.split("-");
  const account = f.accounts[name];
  const lawyer = kind.toLowerCase().includes("lawyer");
  const headers = { "X-Client-App": lawyer ? "lawyer" : "user" };
  if (native) headers["X-Client-Tenant"] = tenant;
  else
    headers.Origin = `http://${tenant.toLowerCase()}${lawyer ? "" : "-client"}.ilovelawyer.localhost:${lawyer ? 48754 : 48753}`;
  const agent = request.agent(app);
  let auth = await agent
    .post("/api/auth/" + (native ? "native/login" : "login"))
    .set(headers)
    .send({ email: account.email, password: account.password });
  assert.equal(auth.status, 200, `login ${name} ${auth.body.code ?? ""}`);
  if (!native) {
    assert.ok(
      auth.headers["set-cookie"]?.some((c) => c.includes("refreshToken=")),
    );
    auth = await agent.post("/api/auth/refresh").set(headers);
    assert.equal(auth.status, 200, `refresh ${name}`);
  }
  headers.Authorization = `Bearer ${auth.body.accessToken}`;
  if (lawyer) headers["X-Organization-Id"] = account.workspaceId;
  return async (method, path, body, expected = 200, extra = {}) => {
    const r = await agent[method]("/api" + path)
      .set({ ...headers, ...extra })
      .send(body);
    assert.ok(
      (Array.isArray(expected) ? expected : [expected]).includes(r.status),
      `${method} ${path.split("?")[0]} expected ${expected} got ${r.status} (${r.body?.code ?? r.body?.message ?? ""})`,
    );
    return r.body;
  };
}
async function main() {
  // Each run gets a separate case and object key. Web and Android lanes remain available.
  const actor = f.accounts["KR-client"];
  const sourceCase = await prisma.case.create({
    data: {
      caseName: "Probe " + randomUUID(),
      userId: actor.id,
      organizationId: actor.workspaceId,
      caseAreas: ["EMPLOYMENT"],
    },
  });
  const keyName = `probe/${sourceCase.id}/\uD55C \uAE00/alpha.txt`;
  await s3.send(
    new aws.PutObjectCommand({ Bucket, Key: keyName, Body: "ALPHA-A1-1111" }),
  );
  const file = await prisma.file.create({
    data: {
      filename: "alpha.txt",
      s3Key: keyName,
      fileUrl: "http://127.0.0.1:19261/kr1111/" + keyName,
    },
  });
  const doc = await prisma.document.create({
    data: {
      caseId: sourceCase.id,
      userId: actor.id,
      organizationId: actor.workspaceId,
      fileId: file.id,
      name: "alpha.txt",
      ragStatus: "READY",
    },
  });
  await prisma.intakeMessage.create({
    data: {
      caseId: sourceCase.id,
      userId: actor.id,
      role: "user",
      content: "TRANSCRIPT_ONLY_1111",
    },
  });
  f.lanes.api = { caseId: sourceCase.id, files: [doc] };
  const C = await login("KR-client", true),
    browser = await login("KR-client"),
    L = await login("KR-lawyer"),
    C2 = await login("KR-otherClient", true),
    L2 = await login("KR-otherLawyer");
  const base = "/client/lawyer-requests",
    lawyerBase = "/client-requests",
    consent = base + "/consent?direct=true&selective=true";
  const wire = await C("get", consent);
  assert.equal(wire.upfrontApproval.mode, "SCOPED_V1");
  const lawyerId = f.accounts["KR-lawyer"].id;
  const make = async (lane, requestId) => {
    const { caseId, files } = f.lanes[lane];
    const preview = await C(
      "get",
      `/client/cases/${caseId}/consultation-preview`,
    );
    const selection = {
      lawyerId,
      summaryVersion: preview.summaryVersion,
      sharedDocumentIds: [files[0].id],
      shareConversation: true,
    };
    const scopePath = `/client/cases/${caseId}/consultation-consent-scope`;
    const scopeBody = {
      ...selection,
      requestId,
      consentVersion: wire.upfrontApproval.consentVersion,
      sharingVersion: wire.upfrontApproval.sharingVersion,
    };
    const scope = await C("post", scopePath, scopeBody);
    assert.deepEqual(Object.keys(scope.documents[0]).sort(), ["id", "name"]);
    const approvalConsent = {
      sharingVersion: wire.upfrontApproval.sharingVersion,
      purposes: wire.upfrontApproval.approvalPermissions.map((p) => p.purpose),
      scopeToken: scope.scopeToken,
    };
    const body = {
      caseId,
      ...selection,
      consentAccepted: true,
      consentVersion: wire.upfrontApproval.consentVersion,
      sharing: {
        version: wire.sharing.version,
        purposes: wire.permissions.map((p) => p.purpose),
        names: ["Party Delta", "Party Echo"],
      },
      approvalConsent,
    };
    return { body, selection, approvalConsent, scopeBody, scopePath };
  };
  const { body, scopeBody, scopePath } = await make("api");
  await C2("post", scopePath, scopeBody, 404);
  for (const remove of [
    (b) => delete b.approvalConsent,
    (b) => delete b.shareConversation,
    (b) => delete b.approvalConsent.scopeToken,
    ...body.sharing.purposes.map(
      (p) => (b) =>
        (b.sharing.purposes = b.sharing.purposes.filter((x) => x !== p)),
    ),
    ...body.approvalConsent.purposes.map(
      (p) => (b) =>
        (b.approvalConsent.purposes = b.approvalConsent.purposes.filter(
          (x) => x !== p,
        )),
    ),
  ]) {
    const invalid = structuredClone(body);
    remove(invalid);
    assert.equal(
      (await C("post", base, invalid, 400, { "Idempotency-Key": randomUUID() }))
        .code,
      "CONSENT_REQUIRED",
    );
  }
  await C("post", base, body, 400);
  const count = () =>
    prisma.clientRequest.count({ where: { caseId: body.caseId } });
  assert.equal(await count(), 0);
  const key = { "Idempotency-Key": randomUUID() };
  const [one, two] = await Promise.all([
    C("post", base, body, 201, key),
    browser("post", base, body, 201, key),
  ]);
  assert.equal(one.id, two.id);
  assert.equal(one.approvalConsented, true);
  assert.equal(await count(), 1);
  assert.equal(
    (await C("post", base, { ...body, note: "changed" }, 409, key)).code,
    "IDEMPOTENCY_CONFLICT",
  );
  const legacy = { ...body, consentVersion: wire.version };
  delete legacy.approvalConsent;
  assert.equal(
    (await C("post", base, legacy, 409, key)).code,
    "IDEMPOTENCY_CONFLICT",
  );
  const id = one.id,
    route = lawyerBase + "/" + id,
    detail = base + "/" + id,
    generation = one.approvalConsentState.generationId;
  assert.equal(
    await prisma.krGenerationReceipt.count({
      where: { generationId: generation },
    }),
    5,
  );
  await C2("get", detail, undefined, 404);
  await L2("get", route, undefined, 404);
  const law = await L("get", route);
  assert.deepEqual(Object.keys(law.approvalConsentState).sort(), [
    "generationId",
    "mode",
    "status",
  ]);
  assert.equal(
    await prisma.case.count({ where: { copiedFromCaseId: body.caseId } }),
    0,
  );
  await L("post", route + "/claim", {});
  await L("get", route + "/parties");
  await L("post", route + "/approve", { noConflict: false }, 400);
  await L("post", route + "/approve", { noConflict: true }, 409);
  await L(
    "post",
    route + "/approve",
    { noConflict: true, expectedGenerationId: generation },
    404,
    {
      "X-Organization-Id": "user:" + lawyerId,
    },
  );
  const source = await prisma.document.findUniqueOrThrow({
    where: { id: body.sharedDocumentIds[0] },
    include: { file: true },
  });
  const original = await s3.send(
    new aws.HeadObjectCommand({ Bucket, Key: source.file.s3Key }),
  );
  const put = await s3.send(
    new aws.PutObjectCommand({
      Bucket,
      Key: source.file.s3Key,
      Body: "ALPHA-A2-1111",
    }),
  );
  assert.notEqual(original.VersionId, put.VersionId);
  assert.equal(
    (
      await L(
        "post",
        route + "/approve",
        { noConflict: true, expectedGenerationId: generation },
        409,
      )
    ).code,
    "CONSULTATION_SCOPE_STALE",
  );
  assert.equal(
    (await browser("get", detail)).approvalConsentState.status,
    "STALE",
  );
  process.env.KR_UPFRONT_CONSENT_ENABLED = "false";
  assert.equal((await C("get", consent)).upfrontApproval, undefined);
  await C("post", scopePath, scopeBody, 404);
  await C("post", base, body, 201, key);
  assert.ok((await C("get", consent + "&requestId=" + id)).upfrontApproval);
  await C2("get", consent + "&requestId=" + id, undefined, 404);
  const next = await make("api", id);
  const renewal = {
    ...next.selection,
    expectedGenerationId: generation,
    approvalConsent: next.approvalConsent,
  };
  const emit = require("node:test").mock.method(require("../../../src/lib/socket"), "emitToUser");
  const renewed = await C("post", detail + "/approval-consents", renewal);
  const current = renewed.approvalConsentState.generationId;
  assert.notEqual(current, generation);
  assert.equal(
    (await C("post", detail + "/approval-consents", renewal))
      .approvalConsentState.generationId,
    current,
  );
  const updates = () => emit.mock.calls.map(call => call.arguments)
    .filter(([, event, payload]) => event === "client-request:updated" && payload.requestId === id);
  assert.deepEqual(updates().map(([recipient]) => recipient), [lawyerId]);
  assert.equal((await L("get", route)).approvalConsentState.generationId, current);
  await C(
    "post",
    detail + "/approval-consents",
    { ...renewal, shareConversation: false },
    409,
  );
  await C(
    "post",
    detail + "/approval-consents",
    {
      lawyerId,
      version: wire.sharing.version,
      purposes: wire.upfrontApproval.approvalPermissions.map((p) => p.purpose),
    },
    409,
  );
  assert.equal(updates().length, 1);
  emit.mock.restore();
  await L(
    "post",
    route + "/approve",
    { noConflict: true, expectedGenerationId: generation },
    409,
  );
  // Replace latest only after final verification, immediately before real S3 CopyObject.
  const originalCopy = Copy.copyObject;
  let copies = 0;
  Copy.copyObject = async (src, dst, version) => {
    assert.equal(version, put.VersionId);
    copies++;
    await s3.send(
      new aws.PutObjectCommand({ Bucket, Key: src, Body: "UNREVIEWED-A3" }),
    );
    return originalCopy(src, dst, version);
  };
  const approvals = await Promise.all([
    L("post", route + "/approve", {
      noConflict: true,
      expectedGenerationId: current,
    }),
    L("post", route + "/approve", {
      noConflict: true,
      expectedGenerationId: current,
    }),
  ]);
  const matter = approvals[0].engagement.lawyerCaseId;
  assert.equal(approvals[1].engagement.lawyerCaseId, matter);
  await L("post", route + "/approve", { noConflict: true }, 409);
  await L("post", route + "/approve", {
    noConflict: true, expectedGenerationId: generation,
  }, 409);
  const replay = await L("post", route + "/approve", {
    noConflict: true, expectedGenerationId: current,
  });
  assert.equal(replay.engagement.lawyerCaseId, matter);
  let docs = [];
  for (let i = 0; i < 100 && !docs.length; i++) {
    docs = await prisma.document.findMany({
      where: { caseId: matter },
      include: { file: true },
    });
    if (!docs.length) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(copies, 1);
  assert.equal(docs.length, 1);
  Copy.copyObject = originalCopy;
  const dest = await s3.send(
    new aws.GetObjectCommand({ Bucket, Key: docs[0].file.s3Key }),
  );
  const hash = createHash("sha256")
    .update(await dest.Body.transformToByteArray())
    .digest("hex");
  assert.equal(
    hash,
    createHash("sha256").update("ALPHA-A2-1111").digest("hex"),
  );
  assert.equal(
    await prisma.auditEvent.count({
      where: { caseId: body.caseId, action: "client_request.approved" },
    }),
    1,
  );
  assert.equal(
    await prisma.krConsentGeneration.count({ where: { requestId: id } }),
    2,
  );
  assert.equal(
    await prisma.krConsentIntent.count({ where: { requestId: id } }),
    1,
  );
  for (const market of ["UK", "PH"]) {
    const actor = await login(market + "-client", true);
    assert.equal((await actor("get", consent)).upfrontApproval, undefined);
    await actor("get", detail, undefined, 404);
    await actor("get", consent + "&requestId=" + id, undefined, 404);
    await actor("post", scopePath, scopeBody, [403, 404]);
    await actor("post", base, body, [403, 404]);
  }
  console.log(
    JSON.stringify({
      signed: "native bearer and refresh-cookie sessions",
      request: id,
      matter,
      sendReplay: true,
      immutableGenerations: 2,
      approvalAudits: 1,
      versionedCopies: copies,
      destinationSha256: hash,
    }),
  );
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
