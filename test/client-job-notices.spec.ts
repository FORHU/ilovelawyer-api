import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import PushDeviceRepo from "../src/repositories/push-device.repository";
import ClientJobNoticesSvc from "../src/services/client-job-notices.service";
import PushPrefs from "../src/services/push-preferences.service";
import PushSvc from "../src/services/push.service";
import { fcmDouble } from "./support/fcm-test-double";

const settle = () => new Promise((r) => setTimeout(r, 150));

/** Waits for the background push of NotificationSvc.announce to reach the FCM double. */
async function sent(count: number) {
  for (let i = 0; i < 50 && fcmDouble.sent.length < count; i++) await new Promise((r) => setTimeout(r, 20));
  return fcmDouble.sent;
}

// Against the local database: every row here belongs to this spec's own fixtures (clients, a
// lawyer, their workspaces and cases) and is removed with them. The privacy-broadcast test puts
// back the tenant settings and environment it found.
describe("client job notices", () => {
  const tag = randomUUID().slice(0, 8);
  const users: string[] = [], orgs: string[] = [], cases: string[] = [];

  async function owner(code: "KR" | "UK", role: "USER" | "LAWYER" = "USER") {
    const tenant = await prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name: code } });
    const username = `jobs-${role.toLowerCase()}-${code.toLowerCase()}-${tag}-${users.length}`;
    const user = await prisma.user.create({ data: { username, email: `${username}@fixture.invalid`, role, tenantId: tenant.id } });
    users.push(user.id);
    const org = await prisma.organization.create({ data: { name: "Fixture", slug: username, createdById: user.id, tenantId: tenant.id, isPersonal: role === "USER" } });
    orgs.push(org.id);
    const c = await prisma.case.create({ data: { userId: user.id, organizationId: org.id, caseName: "Fixture" } });
    cases.push(c.id);
    await PushDeviceRepo.register({ installationId: randomUUID(), token: `fcm-${randomUUID()}`, userId: user.id, tenantCode: code, platform: "ANDROID", locale: code === "KR" ? "ko" : "en" });
    return { userId: user.id, caseId: c.id };
  }

  let kr: { userId: string; caseId: string }, uk: { userId: string; caseId: string }, lawyer: { userId: string; caseId: string };
  before(async () => {
    kr = await owner("KR");
    uk = await owner("UK");
    lawyer = await owner("UK", "LAWYER");
  });
  afterEach(() => fcmDouble.reset());
  after(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: users } } });
    await prisma.case.deleteMany({ where: { id: { in: cases } } });
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("tells a KR client their story was read, in Korean, and opens the story screen", async () => {
    fcmDouble.enable();
    await ClientJobNoticesSvc.storyRead(kr.caseId);
    const rows = await prisma.notification.findMany({ where: { userId: kr.userId, type: "STORY_READY" } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.title, "이야기를 정리했습니다");
    assert.equal(rows[0]!.link, `/cases/${kr.caseId}/story`);
    const [message] = await sent(1);
    assert.equal(message!.data!.link, `/cases/${kr.caseId}/story`);
    assert.equal(message!.data!.type, "STORY_READY");
    assert.equal(message!.notification!.title, "이야기를 정리했습니다");
  });

  it("says nothing about a lawyer's case", async () => {
    await ClientJobNoticesSvc.storyRead(lawyer.caseId);
    await ClientJobNoticesSvc.evidenceRead(lawyer.caseId);
    assert.equal(await prisma.notification.count({ where: { userId: lawyer.userId } }), 0);
  });

  it("raises one evidence row per batch, and pushes it only once the client turns it on", async () => {
    fcmDouble.enable();
    await Promise.all([ClientJobNoticesSvc.evidenceRead(uk.caseId), ClientJobNoticesSvc.evidenceRead(uk.caseId)]);
    await ClientJobNoticesSvc.evidenceRead(uk.caseId);
    const first = await prisma.notification.findMany({ where: { userId: uk.userId, type: "EVIDENCE_READY" } });
    assert.equal(first.length, 1);
    assert.equal(first[0]!.title, "Your files have been read");
    assert.equal(first[0]!.link, `/cases/${uk.caseId}/documents`);
    await settle();
    assert.equal(fcmDouble.sent.length, 0, "evidence is off by default");

    // Read in the bell: the next file starts a new batch, now pushed.
    await prisma.notification.update({ where: { id: first[0]!.id }, data: { isRead: true } });
    await PushPrefs.save(uk.userId, { evidence: true });
    await ClientJobNoticesSvc.evidenceRead(uk.caseId);
    assert.equal(await prisma.notification.count({ where: { userId: uk.userId, type: "EVIDENCE_READY" } }), 2);
    const [message] = await sent(1);
    assert.equal(message!.data!.link, `/cases/${uk.caseId}/documents`);
    assert.equal(message!.data!.userId, uk.userId);
  });

  it("keeps each kind's default until the client chooses", async () => {
    assert.deepEqual(await PushPrefs.get(kr.userId), { lawyer: true, story: true, evidence: false, account: true });
    assert.deepEqual(await PushPrefs.save(kr.userId, { story: false }), { lawyer: true, story: false, evidence: false, account: true });
    assert.deepEqual(await PushPrefs.save(kr.userId, { evidence: true }), { lawyer: true, story: false, evidence: true, account: true });
    fcmDouble.enable();
    await ClientJobNoticesSvc.storyRead(kr.caseId);
    await settle();
    assert.equal(fcmDouble.sent.length, 0, "story pushes are off for this client now");
    assert.equal(await prisma.notification.count({ where: { userId: kr.userId, type: "STORY_READY" } }), 2, "the bell row is written either way");
  });

  it("tells a market's phones once when a deploy changes its client privacy notice", async () => {
    const key = "push.clientPrivacyNotice";
    const envNames = ["KR", "PH", "UK"].map((c) => `PRIVACY_NOTICE_VERSION_${c}_CLIENT`);
    const savedEnv = Object.fromEntries(envNames.map((n) => [n, process.env[n]]));
    const ukTenant = await prisma.tenant.findUniqueOrThrow({ where: { code: "UK" } });
    const savedRow = await prisma.tenantSetting.findUnique({ where: { tenantId_key: { tenantId: ukTenant.id, key } } });
    try {
      for (const n of envNames) delete process.env[n];
      await prisma.tenantSetting.deleteMany({ where: { tenantId: ukTenant.id, key } });
      fcmDouble.enable();

      process.env.PRIVACY_NOTICE_VERSION_UK_CLIENT = `fixture-${tag}-1`;
      await PushSvc.announcePrivacyRevisions();
      await PushSvc.announcePrivacyRevisions();
      assert.equal(fcmDouble.sent.length, 0, "the first boot only records the revision");

      process.env.PRIVACY_NOTICE_VERSION_UK_CLIENT = `fixture-${tag}-2`;
      await Promise.all([PushSvc.announcePrivacyRevisions(), PushSvc.announcePrivacyRevisions()]);
      assert.deepEqual(fcmDouble.sent, [{ topic: "uk-clients", data: { type: "notices-changed", kind: "privacy", tenant: "UK" }, android: { priority: "NORMAL" } }]);
    } finally {
      for (const n of envNames) {
        if (savedEnv[n] === undefined) delete process.env[n];
        else process.env[n] = savedEnv[n];
      }
      await prisma.tenantSetting.deleteMany({ where: { tenantId: ukTenant.id, key } });
      if (savedRow) await prisma.tenantSetting.create({ data: { tenantId: savedRow.tenantId, key, value: savedRow.value ?? {}, updatedById: savedRow.updatedById } });
    }
  });
});
