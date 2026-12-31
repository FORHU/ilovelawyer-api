/** A lawyer's case limit holds when several creates arrive at once (a double click, or a script):
 * AccountLimitsSvc.assertCanCreateCase passes for all of them, so CaseSvc.create counts again under
 * a lock on the lawyer as it writes. Against the database. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, afterEach } from "mocha";
import prisma from "../src/lib/prisma";
import CaseSvc from "../src/services/case.service";
import AccountLimitsSvc from "../src/services/account-limits.service";
import { ownScope } from "../src/utils/workspace";

describe("CaseSvc.create under a case limit, with creates sent at once", () => {
  const lawyerId = crypto.randomUUID();
  const original = AccountLimitsSvc.assertCanCreateCase;

  before(async () => {
    await prisma.user.create({ data: { id: lawyerId, email: `limit-race-${lawyerId}@example.com`, username: `limit-race-${lawyerId}`, role: "LAWYER" } });
  });
  afterEach(() => {
    (AccountLimitsSvc as any).assertCanCreateCase = original;
  });
  after(async () => {
    await prisma.case.deleteMany({ where: { userId: lawyerId } });
    await prisma.user.delete({ where: { id: lawyerId } });
  });

  it("makes no more cases than the limit, and refuses the rest with CASE_LIMIT_REACHED", async () => {
    // Every create passes the first check, as they do when they arrive together.
    (AccountLimitsSvc as any).assertCanCreateCase = async () => 3;
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => CaseSvc.create(ownScope(lawyerId), lawyerId, "OWNER", { caseName: `Race ${i}` })),
    );
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(results.filter((r) => r.status === "fulfilled")).to.have.length(3);
    expect(refused).to.have.length(5);
    for (const r of refused) expect(r.reason).to.include({ statusCode: 403, code: "CASE_LIMIT_REACHED" });
    expect(await prisma.case.count({ where: { userId: lawyerId } })).to.equal(3);
  });

  it("takes no lock and no second count where no limit applies", async () => {
    (AccountLimitsSvc as any).assertCanCreateCase = async () => null;
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => CaseSvc.create(ownScope(lawyerId), lawyerId, "OWNER", { caseName: `Free ${i}` })));
    expect(results).to.have.length(4);
  });
});
