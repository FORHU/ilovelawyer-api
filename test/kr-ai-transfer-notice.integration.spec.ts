import { expect } from "chai";
import { describe, it } from "mocha";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import prisma from "../src/lib/prisma";
import KrAiTransferNoticeSvc, { LEGACY_KR_TRANSFER_VERSION } from "../src/services/kr-ai-transfer-notice.service";

const run = process.env.KR_NOTICE_TEST_DATABASE === "1" ? describe : describe.skip;

run("KR AI transfer notice (isolated database)", () => {
  it("imports the exact old notice, preserves its grants and requires the current version", async () => {
    expect(process.env.DATABASE_URL).to.match(/localhost:5432\/legalrag_kr_notice_qa(?:\?|$)/);
    const copy = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "kr-ai-transfer-v1.json"), "utf8")) as { en: string; ko: string };
    const suffix = randomUUID();
    const admin = await prisma.user.create({ data: { username: `notice-admin-${suffix}`, email: `notice-admin-${suffix}@example.test`, role: "ADMIN" } });
    const client = await prisma.user.create({ data: { username: `notice-client-${suffix}`, email: `notice-client-${suffix}@example.test` } });
    process.env.KR_PUBLISHED_AI_TRANSFER_VERSION = LEGACY_KR_TRANSFER_VERSION;

    let state = await KrAiTransferNoticeSvc.get();
    expect(state.published).to.equal(null);
    expect(state.legacyImportAvailable).to.equal(true);
    state = await KrAiTransferNoticeSvc.saveDraft(copy.en, `${copy.ko} changed`, state.draft.revision);
    try {
      await KrAiTransferNoticeSvc.publish(state.draft.revision, admin.id, true);
      expect.fail("modified legacy text was imported");
    } catch (err) {
      expect((err as { code?: string }).code).to.equal("NOTICE_IMPORT_MISMATCH");
    }
    try {
      await KrAiTransferNoticeSvc.publish(state.draft.revision, admin.id);
      expect.fail("legacy import was skipped");
    } catch (err) {
      expect((err as { code?: string }).code).to.equal("NOTICE_IMPORT_REQUIRED");
    }
    state = await KrAiTransferNoticeSvc.saveDraft(copy.en, copy.ko, state.draft.revision);
    await prisma.$transaction((tx) => KrAiTransferNoticeSvc.setConsent(tx, client.id, true, "case_step"));
    state = await KrAiTransferNoticeSvc.publish(state.draft.revision, admin.id, true);
    expect(state.published?.version).to.equal(LEGACY_KR_TRANSFER_VERSION);
    const oldGrant = await prisma.consent.findUniqueOrThrow({ where: { userId_purpose: { userId: client.id, purpose: "OVERSEAS_TRANSFER_AI" } } });
    expect(oldGrant.version).to.equal(state.published?.version);

    state = await KrAiTransferNoticeSvc.saveDraft(`${copy.en} Updated.`, copy.ko, state.draft.revision);
    const priorRevision = state.draft.revision;
    state = await KrAiTransferNoticeSvc.publish(priorRevision, admin.id);
    const nextVersion = state.published!.version;
    expect(nextVersion).not.to.equal(oldGrant.version);
    expect(await prisma.krAiTransferNoticeVersion.count()).to.equal(2);
    for (const shown of [oldGrant.version, undefined]) {
      try {
        await prisma.$transaction((tx) => KrAiTransferNoticeSvc.setConsent(tx, client.id, true, "case_step", shown));
        expect.fail("stale notice grant was accepted");
      } catch (err) {
        expect((err as { code?: string }).code).to.equal("NOTICE_CHANGED");
      }
    }
    const updated = await prisma.$transaction((tx) => KrAiTransferNoticeSvc.setConsent(tx, client.id, true, "case_step", nextVersion));
    expect(updated.version).to.equal(nextVersion);
    try {
      await KrAiTransferNoticeSvc.saveDraft(copy.en, copy.ko, priorRevision);
      expect.fail("stale draft was saved");
    } catch (err) {
      expect((err as { code?: string }).code).to.equal("NOTICE_DRAFT_STALE");
    }
    const withdrawn = await prisma.$transaction((tx) => KrAiTransferNoticeSvc.setConsent(tx, client.id, false, "settings"));
    expect(withdrawn.withdrawnAt).to.be.instanceOf(Date);
  });
});
