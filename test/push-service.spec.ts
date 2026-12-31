import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, it } from "mocha";
import type { Notification, PushDevice } from "@prisma/client";
import PushDeviceRepo from "../src/repositories/push-device.repository";
import PushSvc, { clientTopic, pushLink, pushMessage } from "../src/services/push.service";
import PushPrefs, { pushKindOf, pushPreferencesSchema, readPushPreferences, type PushPreferences } from "../src/services/push-preferences.service";
import { fcmDouble } from "./support/fcm-test-double";

// PushSvc against stubbed device rows and push choices: no database, and FCM is the test double.
const repo = PushDeviceRepo as unknown as Record<string, unknown>;
const real = { forUser: repo.forUser, removeTokens: repo.removeTokens };
const prefs = PushPrefs as unknown as Record<string, unknown>;
const realGet = prefs.get;

function notification(over: Partial<Notification> = {}): Notification {
  return {
    id: randomUUID(),
    userId: "client-1",
    organizationId: null,
    type: "CLIENT_REQUEST",
    title: "Your refund is on its way",
    message: "We refunded £120.00 to the card you paid with.",
    link: "/cases/case-1",
    isRead: false,
    readAt: null,
    createdAt: new Date(),
    ...over,
  };
}

function device(over: Partial<PushDevice> = {}): PushDevice {
  return {
    id: randomUUID(),
    installationId: randomUUID(),
    token: `token-${randomUUID()}`,
    userId: "client-1",
    tenantCode: "UK",
    platform: "ANDROID",
    locale: "en",
    appVersion: null,
    createdAt: new Date(),
    lastSeenAt: new Date(),
    ...over,
  };
}

describe("PushSvc", () => {
  let devices: PushDevice[] = [];
  let removed: string[][] = [];
  let choices: PushPreferences = readPushPreferences(null);

  before(() => {
    prefs.get = async () => choices;
    repo.forUser = async () => devices;
    repo.removeTokens = async (tokens: string[]) => {
      removed.push(tokens);
      return { count: tokens.length };
    };
  });
  afterEach(() => {
    fcmDouble.reset();
    devices = [];
    removed = [];
    choices = readPushPreferences(null);
  });
  after(() => {
    Object.assign(repo, real);
    prefs.get = realGet;
  });

  it("has every kind on except evidence until the client chooses", () => {
    assert.deepEqual(readPushPreferences(null), { lawyer: true, story: true, evidence: false, account: true });
    assert.deepEqual(readPushPreferences({ evidence: true, story: false, lawyer: "no", other: true }), { lawyer: true, story: false, evidence: true, account: true });
    assert.deepEqual(readPushPreferences([true]), readPushPreferences(null));
    assert.equal(pushKindOf("STORY_READY"), "story");
    assert.equal(pushKindOf("EVIDENCE_READY"), "evidence");
    assert.equal(pushKindOf("SYSTEM"), "account");
    assert.equal(pushKindOf("KR_CONSULTATION_APPROVED"), "lawyer");
    assert.equal(pushKindOf("CLIENT_REQUEST"), "lawyer");
    assert.ok(pushPreferencesSchema.validate({}).error);
    assert.ok(pushPreferencesSchema.validate({ evidence: "yes" }).error);
    assert.ok(pushPreferencesSchema.validate({ marketing: true }).error);
    assert.deepEqual(pushPreferencesSchema.validate({ evidence: true }).value, { evidence: true });
  });

  it("sends only the kinds the client wants", async () => {
    fcmDouble.enable();
    devices = [device()];
    await PushSvc.toUser(notification({ type: "EVIDENCE_READY", link: "/cases/case-1/documents" }));
    assert.equal(fcmDouble.sent.length, 0);
    choices = { ...choices, evidence: true, lawyer: false };
    await PushSvc.toUser(notification({ type: "EVIDENCE_READY", link: "/cases/case-1/documents" }));
    await PushSvc.toUser(notification({ type: "CLIENT_REQUEST" }));
    assert.deepEqual(fcmDouble.sent.map((m) => m.data!.type), ["EVIDENCE_READY"]);
    assert.equal(fcmDouble.sent[0]!.android!.notification!.channel_id, "case_updates");
  });

  it("broadcasts a data-only notices change to one market's phones", async () => {
    await PushSvc.toTopic("PH", "ai");
    assert.equal(fcmDouble.sent.length, 0, "nothing while push is off");
    fcmDouble.enable();
    await PushSvc.toTopic("PH", "ai");
    assert.deepEqual(fcmDouble.sent, [{ topic: "ph-clients", data: { type: "notices-changed", kind: "ai", tenant: "PH" }, android: { priority: "NORMAL" } }]);
    assert.equal(clientTopic("KR"), "kr-clients");
    fcmDouble.reply = () => ({ ok: false, unregistered: false, code: "UNAVAILABLE" });
    await PushSvc.toTopic("UK", "privacy");
  });

  it("keeps client links and sends anything else to the inbox", () => {
    assert.equal(pushLink("/cases/abc"), "/cases/abc");
    assert.equal(pushLink("/cases/abc?tab=lawyer"), "/cases/abc?tab=lawyer");
    assert.equal(pushLink("/settings"), "/settings");
    assert.equal(pushLink("/homepage/client-requests"), "/notifications");
    assert.equal(pushLink("/casesx"), "/notifications");
    assert.equal(pushLink("https://evil.example/cases/1"), "/notifications");
    assert.equal(pushLink(null), "/notifications");
  });

  it("puts the title on the lock screen but not the message, in the device's language", () => {
    const n = notification();
    const en = pushMessage(n, device());
    assert.equal(en.notification!.title, n.title);
    assert.equal(en.notification!.body, "Open the app to see the details.");
    assert.ok(!JSON.stringify(en).includes("£120.00"));
    const ko = pushMessage(n, device({ locale: "ko", tenantCode: "KR" }));
    assert.equal(ko.notification!.body, "앱에서 자세한 내용을 확인하세요.");
  });

  it("carries what the app needs to open the right account's page", () => {
    const n = notification({ link: "/cases/case-9?tab=lawyer", type: "KR_CONSULTATION_APPROVED" });
    const d = device({ tenantCode: "KR" });
    const m = pushMessage(n, d);
    assert.equal(m.token, d.token);
    assert.deepEqual(m.data, { link: "/cases/case-9?tab=lawyer", notificationId: n.id, type: n.type, tenant: "KR", userId: "client-1" });
    assert.deepEqual(m.android, { priority: "HIGH", notification: { channel_id: "case_updates", tag: n.id } });
    assert.equal(pushMessage(notification({ type: "SYSTEM" }), d).android!.notification!.channel_id, "account");
  });

  it("does nothing while push is off", async () => {
    devices = [device()];
    await PushSvc.toUser(notification());
    assert.equal(fcmDouble.sent.length, 0);
  });

  it("sends to every device and removes only the unregistered ones", async () => {
    fcmDouble.enable();
    const [kept, gone, flaky] = [device(), device(), device()];
    devices = [kept, gone, flaky];
    fcmDouble.reply = (m) =>
      m.token === gone.token ? { ok: false, unregistered: true, code: "UNREGISTERED" }
        : m.token === flaky.token ? { ok: false, unregistered: false, code: "UNAVAILABLE" }
          : { ok: true };
    await PushSvc.toUser(notification());
    assert.deepEqual(fcmDouble.sent.map((m) => m.token).sort(), [kept.token, gone.token, flaky.token].sort());
    assert.deepEqual(removed, [[gone.token]]);
  });

  it("never throws into the caller", async () => {
    fcmDouble.enable();
    repo.forUser = async () => {
      throw new Error("database down");
    };
    try {
      await PushSvc.toUser(notification());
    } finally {
      repo.forUser = async () => devices;
    }
  });
});
