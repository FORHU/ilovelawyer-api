import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import Timeline from "../src/services/client-timeline.service";
import type { ClientWorkspace } from "../src/services/client-case.service";
import type { CaseIntake } from "../src/types/client-intake";
import Intake from "../src/repositories/client-intake.repository";
import LegacyTimeline from "../src/repositories/case-timeline.repository";
import { AI_KEY_DATE_STATUS } from "../src/constants";
import { addEvent, editEvent, type EventFields } from "../src/validation/client-timeline.validation";
import { intakeFieldEncryptionEnabled } from "../src/utils/intake-field-crypto";
import { INTAKE_SOURCE_VALIDATION_VERSION } from "../src/utils/intake-document-provenance";

const base: EventFields = {
  title: "Payment",
  explanation: "Witness described an earlier date",
  people: ["Han"],
  date: null,
  datePrecision: "UNKNOWN",
  approximate: false,
  disputed: true,
  links: [],
};

describe("client timeline input", () => {
  it("validates calendar precision, uncertainty, and unique typed edges", () => {
    const input = { ...base, id: randomUUID() };
    for (const [date, datePrecision] of [
      [null, "UNKNOWN"],
      ["2024-02-29", "DAY"],
      ["2025-02", "MONTH"],
      ["2025", "YEAR"],
    ])
      assert.equal(addEvent.validate({ ...input, date, datePrecision }).error, undefined);
    for (const [date, datePrecision] of [
      [null, "DAY"],
      ["2025-02-29", "DAY"],
      ["2025-13", "MONTH"],
      ["2025-01-01", "YEAR"],
      ["2025", "UNKNOWN"],
    ])
      assert(addEvent.validate({ ...input, date, datePrecision }).error);
    const link = { kind: "DOCUMENT", itemId: randomUUID() };
    assert(addEvent.validate({ ...input, links: [link, link] }).error);
    assert(editEvent.validate({ ...base, revision: "1" }).error);
  });
});
const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(url.hostname) && /^\/qa_783_[a-z0-9_]+$/.test(url.pathname);
(isolated ? describe : describe.skip)("client timeline against isolated PostgreSQL", () => {
  async function fixture() {
    const key = randomUUID();
    const tenant = await prisma.tenant.upsert({ where: { code: "KR" }, create: { code: "KR", name: "KR" }, update: {} });
    const user = await prisma.user.create({ data: { username: key, email: `${key}@fixture.invalid`, tenantId: tenant.id } });
    const org = await prisma.organization.create({
      data: { tenantId: tenant.id, createdById: user.id, isPersonal: true, name: key, slug: key },
    });
    const matter = await prisma.case.create({ data: { userId: user.id, organizationId: org.id, caseName: key } });
    const workspace: ClientWorkspace = { id: org.id, role: "OWNER", tenantCode: "KR" };
    const document = () =>
      prisma.document.create({ data: { name: "receipt.png", caseId: matter.id, organizationId: org.id, userId: user.id } });
    const reference = () =>
      prisma.clientEvidenceReference.create({ data: { id: randomUUID(), caseId: matter.id, label: "Witness receipt" } });
    return { workspace, caseId: matter.id, document, reference };
  }
  it("protects many-to-many items, handwritten context and versioned replay", async () => {
    const a = await fixture(),
      b = await fixture();
    const [first, second, held, foreign, foreignRef] = await Promise.all([
      a.document(),
      a.document(),
      a.reference(),
      b.document(),
      b.reference(),
    ]);
    const fields: EventFields = {
      ...base,
      links: [
        { kind: "DOCUMENT", itemId: first.id },
        { kind: "DOCUMENT", itemId: second.id },
        { kind: "REFERENCE", itemId: held.id },
      ],
    };
    const id = randomUUID();
    const create = () => Timeline.add(a.workspace, a.caseId, id, fields);
    const [one, two] = await Promise.all([create(), create()]);
    assert.deepEqual(one, two);
    assert.equal(one.revision, 1);
    const shared = await Timeline.add(a.workspace, a.caseId, randomUUID(), {
      ...base,
      title: "Answer",
      date: "2026-03",
      datePrecision: "MONTH",
      approximate: true,
      links: [fields.links[0]],
    });
    const listed = await Timeline.list(a.workspace, a.caseId);
    assert.deepEqual(
      listed.map((e) => e.id),
      [shared.id, id],
    );
    assert.deepEqual(listed[1], one);
    const stored = await prisma.clientTimelineEvent.findUniqueOrThrow({ where: { caseId_id: { caseId: a.caseId, id } } });
    if (intakeFieldEncryptionEnabled()) assert(!stored.context.includes("Witness"));
    await assert.rejects(Timeline.list(b.workspace, a.caseId), { statusCode: 404 });
    await assert.rejects(Timeline.edit(b.workspace, a.caseId, id, 1, fields), { statusCode: 404 });
    for (const extra of [
      { kind: "DOCUMENT" as const, itemId: foreign.id },
      { kind: "REFERENCE" as const, itemId: foreignRef.id },
    ]) {
      await assert.rejects(Timeline.edit(a.workspace, a.caseId, id, 1, { ...fields, links: [...fields.links, extra] }), {
        statusCode: 404,
      });
      await assert.rejects(Timeline.add(a.workspace, a.caseId, randomUUID(), { ...fields, links: [extra] }), {
        statusCode: 404,
      });
    }
    const changed = { ...fields, date: "2026-03-05", datePrecision: "DAY" as const, links: fields.links.slice(1) };
    const patch = () => Timeline.edit(a.workspace, a.caseId, id, 1, changed);
    const [edit, replay] = await Promise.all([patch(), patch()]);
    assert.deepEqual(edit, replay);
    assert.equal(edit.revision, 2);
    await assert.rejects(Timeline.edit(a.workspace, a.caseId, id, 1, fields), { statusCode: 409 });
    assert(await prisma.document.findUnique({ where: { id: first.id } }));
    assert.equal((await Timeline.list(a.workspace, a.caseId)).find((e) => e.id === shared.id)?.links[0].itemId, first.id);
  });
  it("preserves a stored event across strategy removal and a promoted intake event across regeneration", async () => {
    const a = await fixture();
    const doc = await a.document();
    const old = await prisma.caseTimelineEvent.create({
      data: {
        caseId: a.caseId,
        title: "AI date",
        documentId: doc.id,
        occurredOn: new Date("2026-03-01T00:00:00Z"),
        source: "AI",
        status: AI_KEY_DATE_STATUS,
      },
    });
    const [legacy] = await Timeline.list(a.workspace, a.caseId);
    assert.equal(legacy.revision, 0);
    assert.equal(legacy.id, old.id);
    assert.equal(legacy.links[0].itemId, doc.id);
    await Timeline.edit(a.workspace, a.caseId, old.id, 0, { ...base, links: legacy.links });
    await LegacyTimeline.replaceAiKeyDates(a.caseId, [doc.id], []);
    const intakeKey = "abc123";
    const message = await prisma.intakeMessage.create({ data: { caseId: a.caseId, role: "user", content: "The payment was late." } });
    const source = { kind: "CLIENT", messageId: message.id, page: null, documentId: null, documentName: null };
    await prisma.caseClientIntake.create({ data: { caseId: a.caseId, data: { sourceValidationVersion: INTAKE_SOURCE_VALIDATION_VERSION,
      timeline: [{ id: intakeKey, text: "The payment was late.", sources: [source] }] } } });
    const promotedId = randomUUID();
    const promote = () => Timeline.add(a.workspace, a.caseId, promotedId, base, intakeKey);
    const promoted = await promote();
    await assert.rejects(Timeline.add(a.workspace, a.caseId, randomUUID(), base, intakeKey), { statusCode: 409 });
    const regenerated: CaseIntake = {
      generatedAt: null,
      status: "READY",
      updates: { allowed: true, leftToday: 1 },
      summary: null,
      people: [],
      timeline: [{ id: "new", text: "Different wording", date: null, datePrecision: "UNKNOWN", sources: [] }],
      facts: [],
      goals: [],
      concerns: [],
      questionsForLawyer: [],
      deadlines: [],
      missing: [],
      conflicts: [],
      storySoFar: [],
      completeness: null,
      formFields: {
        parties: [],
        witnesses: [],
        timeline: [],
        clientGoals: [],
        relationship: [],
        roleAndTerms: [],
        reasonGiven: [],
        typeOfAction: [],
        venue: null,
        missing: [],
      },
    };
    await Intake.saveResult(a.caseId, { data: regenerated, fingerprint: "regenerated" }, null);
    assert.deepEqual(await promote(), promoted);
    const rows = await Timeline.list(a.workspace, a.caseId);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((e) => e.id === old.id)?.date, null);
    assert.deepEqual(
      rows.find((e) => e.id === promotedId),
      promoted,
    );
  });
});
