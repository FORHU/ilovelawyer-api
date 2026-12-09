// Reserve one fresh independent lane, then verify the actual listener through normal logins.
const { join } = require("node:path");
const {
  writeFileSync,
  mkdirSync,
  existsSync,
  readFileSync,
} = require("node:fs");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { prisma, seed, output } = require("./serve.cjs");
async function reserve() {
  const lane = process.argv[2];
  if (!/^[a-z][a-z0-9-]{1,48}$/.test(lane || ""))
    throw Error("Specify a unique lowercase lane name");
  const dir = join(output, lane);
  const access = join(dir, "private-access.json");
  // Never re-seed an existing lane. A failed verification can resume with the same isolated identities.
  mkdirSync(dir, { recursive: true });
  const f = existsSync(access)
    ? JSON.parse(readFileSync(access))
    : await seed(lane, access);
  const data = f.lanes[lane],
    C = f.accounts["KR-client"],
    L = f.accounts["KR-lawyer"];
  const origin = f.url;
  const registration = await prisma.lawyerKrRegistration.findUnique({
    where: { userId: L.id },
  });
  if (!registration?.registrationNumber?.trim()) {
    const registrationNumber = `SYN-KR-${L.id}`;
    await prisma.lawyerKrRegistration.upsert({
      where: { userId: L.id },
      create: { userId: L.id, registrationNumber, specialties: [] },
      update: { registrationNumber },
    });
  }
  async function route(path, headers, body) {
    // Native requests have no browser Fetch Metadata headers.
    const res = await require("axios").request({
      url: origin + "/api" + path,
      method: body ? "POST" : "GET",
      headers: { ...headers, "Content-Type": "application/json" },
      data: body,
      proxy: false,
      validateStatus: () => true,
    });
    if (res.status !== 200) throw Error(`${path.split("?")[0]} returned ${res.status}`);
    return res.data;
  }
  const headers = { "X-Client-App": "user", "X-Client-Tenant": "KR" };
  const login = await route("/auth/native/login", headers, {
    email: C.email,
    password: C.password,
  });
  headers.Authorization = "Bearer " + login.accessToken;
  const lawyerHeaders = {
    Origin: "http://kr.localhost:48754",
    "X-Client-App": "lawyer",
  };
  const signed = await fetch(origin + "/api/auth/login", {
    method: "POST",
    headers: { ...lawyerHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ email: L.email, password: L.password }),
  });
  assert.equal(signed.status, 200);
  const cookie = signed.headers
    .getSetCookie()
    .find((c) => c.startsWith("refreshToken="))
    .split(";")[0];
  const refreshed = await fetch(origin + "/api/auth/refresh", {
    method: "POST",
    headers: { ...lawyerHeaders, Cookie: cookie },
  });
  assert.equal(refreshed.status, 200);
  lawyerHeaders.Authorization =
    "Bearer " + (await refreshed.json()).accessToken;
  lawyerHeaders["X-Organization-Id"] = L.workspaceId;
  await route("/organizations/" + L.workspaceId, lawyerHeaders);
  const consent = await route(
    "/client/lawyer-requests/consent?direct=true&selective=true",
    headers,
  );
  const profile = await route("/client/lawyers/" + L.id, headers);
  assert.ok(profile.registrationNumber?.trim());
  assert.equal(profile.id, L.id);
  assert.equal(
    (
      await route(
        "/client/lawyer-requests/eligibility?caseId=" + data.caseId,
        headers,
      )
    ).eligible,
    true,
  );
  const preview = await route(
    `/client/cases/${data.caseId}/consultation-preview`,
    headers,
  );
  const file = data.files[0];
  const { url } = await route(
    `/client/cases/${data.caseId}/documents/${file.id}/url`,
    headers,
  );
  assert.match(url, /^\/files\/[^/]+$/);
  const resolved = await route(
    "/files/resolve?token=" + encodeURIComponent(url.slice(7)),
    {},
  );
  assert.equal(new URL(resolved.url).origin, process.env.AWS_S3_ENDPOINT);
  for (const previewUrl of [origin + url, resolved.url]) {
    const bytes = await fetch(previewUrl);
    assert.equal(bytes.status, 200);
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(await bytes.arrayBuffer()))
        .digest("hex"),
      file.hash,
    );
  }
  const original = await prisma.document.findUniqueOrThrow({
    where: { id: file.id },
    select: { file: { select: { s3Key: true } } },
  });
  const reviewed = await route(
    `/client/cases/${data.caseId}/consultation-consent-scope`,
    headers,
    {
      lawyerId: L.id,
      sharedDocumentIds: [file.id],
      shareConversation: false,
      summaryVersion: preview.summaryVersion,
      consentVersion: consent.upfrontApproval.consentVersion,
      sharingVersion: consent.upfrontApproval.sharingVersion,
    },
  );
  assert.equal(reviewed.lawyer.id, L.id);
  assert.deepEqual(reviewed.documents, [{ id: file.id, name: file.name }]);
  assert.equal(
    await prisma.clientRequest.count({ where: { caseId: data.caseId } }),
    0,
  );
  const apiSha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const defines = join(dir, "private-android-defines.json");
  writeFileSync(
    defines,
    JSON.stringify(
      {
        MOBILE_API_ORIGIN: origin,
        CONSENT_QA_EMAIL: C.email,
        CONSENT_QA_PASSWORD: C.password,
        CONSENT_QA_CASE_ID: data.caseId,
        CONSENT_QA_LAWYER_ID: L.id,
        CONSENT_QA_DOCUMENT_ID: file.id,
      },
      null,
      2,
    ),
  );
  const manifest = {
    lane,
    privateAndroidDefines: defines,
    apiOrigin: origin,
    apiSha,
    privateAccess: access,
    caseId: data.caseId,
    clientId: C.id,
    clientWorkspaceId: C.workspaceId,
    lawyerId: L.id,
    lawyerWorkspaceId: L.workspaceId,
    documents: data.files,
    selectedObjectKey: original.file.s3Key,
    lawyerRegistrationNumber: profile.registrationNumber,
    storageOrigin: process.env.AWS_S3_ENDPOINT,
    initialRequestCount: 0,
    verified: [
      "signed KR native client",
      "signed refresh-cookie lawyer workspace",
      "scope for exact selected document and named lawyer",
      "eligible case and nonblank KR registration",
      "same-origin native preview and resolved MinIO presigned response matched selected SHA-256",
    ],
    start: `$env:KR1111_FIXTURE_PORT='${new URL(origin).port}'\nnode scripts/fixtures/kr-scoped-consent/serve.cjs`,
    android:
      `adb -s <device> reverse tcp:${new URL(origin).port} tcp:${new URL(origin).port}\nflutter test integration_test/paired_consultation_consent_test.dart -d <device> --dart-define-from-file="` +
      defines +
      '"',
    reset:
      `$env:KR1111_FIXTURE_PORT='${new URL(origin).port}'\nnode scripts/fixtures/kr-scoped-consent/reserve.cjs <new-unique-lane-name>`,
    cleanup:
      "After all lanes are released, stop the fixture node process and run docker compose -f scripts/fixtures/kr-scoped-consent/compose.yaml down -v",
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(join(dir, "manifest.json"), apiSha);
}
reserve()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
