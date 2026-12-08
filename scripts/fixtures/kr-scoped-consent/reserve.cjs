// Reserve one fresh independent lane, then verify the actual listener through normal logins.
const { join } = require("node:path");
const { writeFileSync, mkdirSync, existsSync, readFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { prisma, seed, output } = require("./serve.cjs");
async function reserve() {
  const lane = process.argv[2];
  if (!/^[a-z][a-z0-9-]{1,48}$/.test(lane || "")) throw Error("Specify a unique lowercase lane name");
  const dir = join(output, lane);
  const access = join(dir, "private-access.json");
  // Never re-seed an existing lane. A failed verification can resume with the same isolated identities.
  mkdirSync(dir, { recursive: true });
  const f = existsSync(access) ? JSON.parse(readFileSync(access)) : await seed(lane, access);
  const data = f.lanes[lane],
    C = f.accounts["KR-client"],
    L = f.accounts["KR-lawyer"];
  const origin = f.url;
  async function route(path, headers, body) {
    const res = await fetch(origin + "/api" + path, {
      method: body ? "POST" : "GET",
      headers: { ...headers, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw Error(`${path.split("?")[0]} returned ${res.status}`);
    return res.json();
  }
  const headers = { "X-Client-App": "user", "X-Client-Tenant": "KR" };
  const login = await route("/auth/native/login", headers, { email: C.email, password: C.password });
  headers.Authorization = "Bearer " + login.accessToken;
  const lawyerHeaders = { Origin: "http://kr.localhost:48754", "X-Client-App": "lawyer" };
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
  lawyerHeaders.Authorization = "Bearer " + (await refreshed.json()).accessToken;
  lawyerHeaders["X-Organization-Id"] = L.workspaceId;
  await route("/organizations/" + L.workspaceId, lawyerHeaders);
  const consent = await route("/client/lawyer-requests/consent?direct=true&selective=true", headers);
  await route("/client/lawyers/" + L.id, headers);
  const preview = await route(`/client/cases/${data.caseId}/consultation-preview`, headers);
  const file = data.files[0];
  const reviewed = await route(`/client/cases/${data.caseId}/consultation-consent-scope`, headers, {
    lawyerId: L.id,
    sharedDocumentIds: [file.id],
    shareConversation: false,
    summaryVersion: preview.summaryVersion,
    consentVersion: consent.upfrontApproval.consentVersion,
    sharingVersion: consent.upfrontApproval.sharingVersion,
  });
  assert.equal(reviewed.lawyer.id, L.id);
  assert.deepEqual(reviewed.documents, [{ id: file.id, name: file.name }]);
  assert.equal(await prisma.clientRequest.count({ where: { caseId: data.caseId } }), 0);
  const apiSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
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
    initialRequestCount: 0,
    verified: [
      "signed KR native client",
      "signed refresh-cookie lawyer workspace",
      "scope for exact selected document and named lawyer",
    ],
    start: "node scripts/fixtures/kr-scoped-consent/serve.cjs",
    android:
      'adb -s <device> reverse tcp:48811 tcp:48811 ; flutter test integration_test/paired_consultation_consent_test.dart -d <device> --dart-define-from-file="' +
      defines +
      '"',
    reset: "node scripts/fixtures/kr-scoped-consent/reserve.cjs <new-unique-lane-name>",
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
