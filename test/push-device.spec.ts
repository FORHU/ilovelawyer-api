import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import { runWithRequestContext } from "../src/lib/request-context";
import AuthRepo from "../src/repositories/auth.repository";
import PushDeviceRepo from "../src/repositories/push-device.repository";
import AuthSvc from "../src/services/auth.service";
import NotificationSvc from "../src/services/notification.service";
import loginToken from "../src/utils/loginToken";
import { fcmDouble } from "./support/fcm-test-double";

// Against the local database: every row here belongs to this spec's own fixture clients, and is
// removed with them (PushDevice cascades from User).
describe("push devices", () => {
  const tag = randomUUID().slice(0, 8);
  const users: string[] = [];
  let kr: string, uk: string;

  const device = (userId: string, over: Partial<Parameters<typeof PushDeviceRepo.register>[0]> = {}) => ({
    installationId: randomUUID(),
    token: `fcm-${randomUUID()}`,
    userId,
    tenantCode: userId === kr ? "KR" : "UK",
    platform: "ANDROID" as const,
    locale: userId === kr ? "ko" : "en",
    ...over,
  });

  async function client(code: "KR" | "UK") {
    const tenant = await prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name: code } });
    const username = `push-${code.toLowerCase()}-${tag}`;
    const user = await prisma.user.create({ data: { username, email: `${username}@fixture.invalid`, role: "USER", tenantId: tenant.id } });
    users.push(user.id);
    return user.id;
  }

  before(async () => {
    kr = await client("KR");
    uk = await client("UK");
  });
  afterEach(async () => {
    fcmDouble.reset();
    await prisma.pushDevice.deleteMany({ where: { userId: { in: users } } });
  });
  after(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: users } } });
    await prisma.session.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("moves an installation to whoever signed in last", async () => {
    const phone = device(kr);
    await PushDeviceRepo.register(phone);
    await PushDeviceRepo.register({ ...phone, userId: uk, tenantCode: "UK", locale: "en" });
    const rows = await prisma.pushDevice.findMany({ where: { installationId: phone.installationId } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.userId, uk);
    assert.equal(rows[0]!.tenantCode, "UK");
    assert.deepEqual(await PushDeviceRepo.forUser(kr), []);
  });

  it("keeps one row per token when the app comes back with a new installation id", async () => {
    const first = device(kr);
    await PushDeviceRepo.register(first);
    const again = { ...first, installationId: randomUUID() };
    await PushDeviceRepo.register(again);
    const rows = await prisma.pushDevice.findMany({ where: { token: first.token } });
    assert.deepEqual(rows.map((r) => r.installationId), [again.installationId]);
  });

  it("removes only the caller's own installation", async () => {
    const phone = device(kr);
    await PushDeviceRepo.register(phone);
    assert.equal((await PushDeviceRepo.remove(phone.installationId, uk)).count, 0);
    assert.equal((await PushDeviceRepo.remove(phone.installationId, kr)).count, 1);
  });

  it("native sign-out forgets the installation it names", async () => {
    const phone = device(kr);
    await PushDeviceRepo.register(phone);
    const { refreshToken } = loginToken(kr, true, "KR");
    await AuthRepo.createSession(kr, refreshToken, new Date(Date.now() + 60_000));
    // As the client app's request: native sessions belong to client accounts.
    await runWithRequestContext(
      { requestId: "push-logout", ip: null, userAgent: null, userId: () => null, organizationId: () => null, tenantCode: () => null, clientApp: "user" },
      () => AuthSvc.logoutNative(refreshToken, "KR", phone.installationId),
    );
    assert.deepEqual(await PushDeviceRepo.forUser(kr), []);
    assert.equal(await prisma.session.count({ where: { refreshToken } }), 0);
  });

  it("a notification reaches every phone of its client and drops a dead token", async () => {
    fcmDouble.enable();
    const [live, dead] = [device(kr), device(kr)];
    await PushDeviceRepo.register(live);
    await PushDeviceRepo.register(dead);
    await PushDeviceRepo.register(device(uk));
    fcmDouble.reply = (m) => (m.token === dead.token ? { ok: false, unregistered: true, code: "UNREGISTERED" } : { ok: true });

    const n = await NotificationSvc.create({ userId: kr, type: "CLIENT_REQUEST", title: "Lawyer approved", message: "Details", link: "/cases/case-1" });
    // announce() sends in the background; wait for the deletion it ends with.
    for (let i = 0; i < 50 && (await PushDeviceRepo.forUser(kr)).length > 1; i++) await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(fcmDouble.sent.map((m) => m.token).sort(), [live.token, dead.token].sort());
    assert.ok(fcmDouble.sent.every((m) => m.data!.notificationId === n.id && m.data!.tenant === "KR" && m.notification!.body === "앱에서 자세한 내용을 확인하세요."));
    assert.deepEqual((await PushDeviceRepo.forUser(kr)).map((d) => d.token), [live.token]);
    assert.equal((await PushDeviceRepo.forUser(uk)).length, 1);
  });

  it("goes with the account", async () => {
    const username = `push-gone-${tag}`;
    const gone = await prisma.user.create({ data: { username, email: `${username}@fixture.invalid`, role: "USER" } });
    await PushDeviceRepo.register(device(gone.id, { tenantCode: "PH" }));
    await prisma.user.delete({ where: { id: gone.id } });
    assert.equal(await prisma.pushDevice.count({ where: { userId: gone.id } }), 0);
  });
});
