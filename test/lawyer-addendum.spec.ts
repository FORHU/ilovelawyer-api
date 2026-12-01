import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import LawyerAddendumSvc from "../src/services/lawyer-addendum.service";
import jwt from "jsonwebtoken";
import validSession from "../src/middleware/valid-session.middleware";
import { ACCESS_TOKEN_SECRET } from "../src/config";

describe("KR lawyer processing agreement", () => {
  const originalDocument = LawyerAddendumSvc.document;
  const originalUser = prisma.user.findUnique;
  const repo = prisma.lawyerAddendumAcceptance;
  const originalFind = repo.findUnique;
  const originalUpsert = repo.upsert;
  const accepted = new Map<string, Date>();
  let version = "fixture-v1";
  let role = "LAWYER";
  let code = "KR";

  beforeEach(() => {
    role = "LAWYER"; code = "KR"; version = "fixture-v1"; accepted.clear();
    LawyerAddendumSvc.document = () => ({ version, title: "Test agreement", sections: [], subprocessors: [] });
    (prisma.user as any).findUnique = async () => ({ role, tenant: { code } });
    (repo as any).findUnique = async ({ where: { userId_version: key } }: any) =>
      accepted.has(`${key.userId}/${key.version}`) ? { acceptedAt: accepted.get(`${key.userId}/${key.version}`) } : null;
    (repo as any).upsert = async ({ create }: any) => {
      const key = `${create.userId}/${create.version}`;
      if (!accepted.has(key)) accepted.set(key, new Date());
      return { ...create, acceptedAt: accepted.get(key) };
    };
  });
  afterEach(() => {
    LawyerAddendumSvc.document = originalDocument;
    prisma.user.findUnique = originalUser; repo.findUnique = originalFind; repo.upsert = originalUpsert;
  });
  async function rejection(p: Promise<unknown>) {
    try { await p; } catch (error: any) { return error.code; }
    return null;
  }
  it("enforces the gate at authenticated file and case endpoints while allowing review and acceptance", async () => {
    const token = jwt.sign({ userId: "a" }, ACCESS_TOKEN_SECRET);
    const run = (baseUrl: string, path: string) => new Promise<string | null>((resolve) => {
      validSession({ headers: { authorization: `Bearer ${token}` }, baseUrl, path } as any, {} as any,
        (error?: any) => resolve(error?.code ?? null));
    });
    for (const [base, path] of [["/api/v1/documents", "/file"], ["/api/files", "/upload"], ["/api/my-cases", "/case"]]) {
      expect(await run(base, path)).to.equal("LAWYER_ADDENDUM_REQUIRED");
    }
    expect(await run("/api/v1/users", "/me/lawyer-addendum")).to.equal(null);
    await LawyerAddendumSvc.accept("a", version);
    expect(await run("/api/files", "/upload")).to.equal(null);
  });
  it("blocks access until each lawyer accepts the displayed version, and asks again after revision", async () => {
    expect(await rejection(LawyerAddendumSvc.assertAccepted("a"))).to.equal("LAWYER_ADDENDUM_REQUIRED");
    const first = await LawyerAddendumSvc.accept("a", version);
    expect(first.acceptedAt).to.be.instanceOf(Date);
    expect(await LawyerAddendumSvc.accept("a", version)).to.deep.equal(first);
    await LawyerAddendumSvc.assertAccepted("a");
    expect((await LawyerAddendumSvc.status("b")).required).to.equal(true);
    version = "fixture-v2";
    expect(await rejection(LawyerAddendumSvc.accept("a", "fixture-v1"))).to.equal("ADDENDUM_VERSION_CHANGED");
    expect((await LawyerAddendumSvc.status("a")).required).to.equal(true);
  });
  it("never accepts a preparing agreement or one for a different role or site", async () => {
    for (const [tenant, accountRole] of [["PH", "LAWYER"], ["UK", "LAWYER"], ["KR", "USER"]]) {
      code = tenant; role = accountRole;
      await LawyerAddendumSvc.assertAccepted("a");
      expect(await rejection(LawyerAddendumSvc.accept("a", version))).to.equal("ADDENDUM_VERSION_CHANGED");
    }
    code = "KR"; role = "LAWYER";
    LawyerAddendumSvc.document = () => null;
    await LawyerAddendumSvc.assertAccepted("a");
    expect(await rejection(LawyerAddendumSvc.accept("a", version))).to.equal("ADDENDUM_VERSION_CHANGED");
    expect(accepted.size).to.equal(0);
  });
});
