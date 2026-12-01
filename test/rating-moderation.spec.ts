import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { Request, Response } from "express";
import { describe, it } from "mocha";
import RatingModeration from "../src/controllers/rating-moderation.controller";
import { adminTenantContext } from "../src/context/admin-tenant";
import prisma from "../src/lib/prisma";
import LawyerProfileRepo from "../src/repositories/lawyer-profile.repository";

const fixture = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const local = ["127.0.0.1", "localhost"].includes(fixture.hostname) && fixture.pathname.startsWith("/qa_uk_rating_");

(local ? describe : describe.skip)("UK rating moderation on PostgreSQL", () => {
  it("requires a reason and UK ownership, updates both public reads and audits one hide", async () => {
    const uk = await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "UK" }, update: {} });
    const ph = await prisma.tenant.upsert({ where: { code: "PH" }, create: { code: "PH", name: "PH" }, update: {} });
    async function user(tenantId: string) {
      const username = randomUUID();
      return prisma.user.create({ data: { username, email: `${username}@example.invalid`, tenantId } });
    }
    const [lawyer, owner, admin, foreign] = await Promise.all([user(uk.id), user(uk.id), user(uk.id), user(ph.id)]);
    async function addRating(clientId: string, tenantId: string | null, rating: number) {
      const matter = await prisma.case.create({ data: { userId: clientId, caseName: "Fixture case" } });
      return prisma.engagementFeedback.create({ data: {
        rating, request: { create: {
          caseId: matter.id, clientId, tenantId, status: "CLOSED", consentVersion: "fixture", consentAcceptedAt: new Date(),
          claims: { create: { lawyerId: lawyer.id, expiresAt: new Date(), outcome: "ENGAGED" } },
        } },
      } });
    }
    const first = await addRating(owner.id, null, 1);
    await addRating(owner.id, uk.id, 5);
    const other = await addRating(foreign.id, ph.id, 3);
    const market = { id: uk.id, code: "UK" as const };
    async function hide(id: string, reason: string, selected = market) {
      const req = { params: { id }, user: { userId: admin.id }, body: { reason } } as unknown as Request;
      return adminTenantContext.run(selected, () => RatingModeration.hide(req, { sendStatus: () => undefined } as unknown as Response));
    }
    assert.deepEqual((await LawyerProfileRepo.ratingsFor([lawyer.id])).get(lawyer.id), { count: 3, average: 3 });
    await assert.rejects(hide(first.id, "  "), /reason/);
    await assert.rejects(hide(other.id, "Wrong tenant"), /not found/);
    await hide(first.id, "Duplicate rating report confirmed");
    await assert.rejects(hide(first.id, "Repeated hide"), /not found/);
    assert.deepEqual((await LawyerProfileRepo.ratingsFor([lawyer.id])).get(lawyer.id), { count: 2, average: 4 });
    assert.deepEqual((await LawyerProfileRepo.feedbackFor(lawyer.id)).map(row => row.rating).sort(), [3, 5]);
    const audit = await prisma.securityAuditEvent.findMany({ where: { targetId: first.id, action: "admin.rating.hidden" } });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actorId, admin.id);
    assert.equal(audit[0].adminTenantCode, "UK");
    assert.deepEqual(audit[0].payload, { reason: "Duplicate rating report confirmed" });
  });
});
