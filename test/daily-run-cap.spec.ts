/** The client case's daily-cap bookkeeping, against the test database: several claims at once
 * (a batch of uploads finishing together) neither clash on the new row nor go over the cap, and a
 * run that never started can be given back. */
import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import prisma from "../src/lib/prisma";
import ClientOverviewRepo from "../src/repositories/client-overview.repository";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";

describe("Daily run cap (CaseClientOverview / CaseClientIntake)", () => {
  let caseId: string;
  let userId: string;

  before(async () => {
    const user = await prisma.user.create({ data: { email: `daily-cap-${Date.now()}@example.com`, username: `daily-cap-${Date.now()}`, password: "x", name: "Daily cap" } as never });
    userId = user.id;
    const created = await prisma.case.create({ data: { userId, caseName: "Daily cap", clientSide: "CLAIMANT" } as never });
    caseId = created.id;
  });

  after(async () => {
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  for (const [name, repo, table] of [
    ["overview", ClientOverviewRepo, "caseClientOverview"],
    ["intake", ClientIntakeRepo, "caseClientIntake"],
  ] as const) {
    it(`${name}: ten claims at once on a case with no row make it once and stop at the cap`, async () => {
      const today = new Date();
      const results = await Promise.all(Array.from({ length: 10 }, () => repo.claimDailyRun(caseId, today, 3)));
      expect(results.filter(Boolean)).to.have.length(3);
      expect(results.filter((r) => r === null)).to.have.length(7);
      expect(results.filter(Boolean).map((r) => r!.leftToday).sort()).to.deep.equal([0, 1, 2]);
      const row = await (prisma as any)[table].findUnique({ where: { caseId } });
      expect(row.runsOnDay).to.equal(3);
    });

    it(`${name}: a run given back can be claimed again, and the count never goes below zero`, async () => {
      const today = new Date();
      await repo.releaseDailyRun(caseId, today);
      expect(await repo.claimDailyRun(caseId, today, 3)).to.deep.equal({ leftToday: 0 });
      for (let i = 0; i < 5; i++) await repo.releaseDailyRun(caseId, today);
      expect((await (prisma as any)[table].findUnique({ where: { caseId } })).runsOnDay).to.equal(0);
    });

    it(`${name}: a give-back that fails is logged, not thrown`, async () => {
      const original = (prisma as any).$executeRaw;
      (prisma as any).$executeRaw = async () => {
        throw new Error("database down");
      };
      try {
        await repo.releaseDailyRun(caseId, new Date());
      } finally {
        (prisma as any).$executeRaw = original;
      }
    });

    it(`${name}: a new UTC day starts again at one`, async () => {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
      expect(await repo.claimDailyRun(caseId, tomorrow, 3)).to.deep.equal({ leftToday: 2 });
      // Giving back with yesterday's date leaves the new day alone.
      await repo.releaseDailyRun(caseId, new Date());
      expect((await (prisma as any)[table].findUnique({ where: { caseId } })).runsOnDay).to.equal(1);
    });
  }
});
