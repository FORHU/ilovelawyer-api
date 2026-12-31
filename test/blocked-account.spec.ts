/** An account blocked in ilovelawyer-admin can't use ilovelawyer: AdminSvc's block ends its
 * sessions, and blockedAccountGate refuses its tokens everywhere but sign-out, refresh and reading
 * its own account. A client is refused at sign-in too, since the client app has no blocked screen.
 * Against the database. */
import crypto from "crypto";
import bcrypt from "bcrypt";
import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import { forgetAccountStatus } from "../src/middleware/blocked-account.middleware";
import AdminSvc from "../src/services/admin.service";

describe("Blocked accounts", () => {
  const password = "Blocked-Test-Pass-2026!";
  const lawyerId = crypto.randomUUID();
  const clientId = crypto.randomUUID();
  const email = (id: string) => `blocked-${id}@example.com`;
  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const setStatus = async (id: string, approvalStatus: "ACTIVE" | "BLOCKED") => {
    await prisma.user.update({ where: { id }, data: { approvalStatus } });
    forgetAccountStatus(id);
  };

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "UK" }, update: {}, create: { code: "UK", name: "United Kingdom" } });
    const hash = await bcrypt.hash(password, 4);
    await prisma.user.createMany({
      data: [
        { id: lawyerId, email: email(lawyerId), username: `blocked-${lawyerId}`, role: "LAWYER", tenantId: tenant.id, password: hash, isEmailVerified: true, approvalStatus: "BLOCKED" },
        { id: clientId, email: email(clientId), username: `blocked-${clientId}`, role: "USER", tenantId: tenant.id, password: hash, isEmailVerified: true, approvalStatus: "BLOCKED" },
      ],
    });
  });

  after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [lawyerId, clientId] } } });
  });

  it("refuses a blocked account's token on the lawyer and client routes, with ACCOUNT_BLOCKED", async () => {
    for (const [id, path] of [[lawyerId, "/api/my-cases"], [lawyerId, "/api/chat/session"], [clientId, "/api/client/cases"], [clientId, "/api/notifications"]] as const) {
      const res = await request(app).get(path).set(auth(id));
      expect(res.status, path).to.equal(403);
      expect(res.body.code, path).to.equal("ACCOUNT_BLOCKED");
    }
  });

  it("still lets it read its own account and sign out", async () => {
    const me = await request(app).get("/api/users/me").set(auth(lawyerId)).expect(200);
    expect(me.body.approvalStatus).to.equal("BLOCKED");
    await request(app).post("/api/auth/logout").set(auth(lawyerId)).expect((res) => expect(res.status).to.not.equal(403));
    // Changing the account is not reading it.
    const patch = await request(app).patch("/api/users/me").set(auth(lawyerId)).send({ name: "New name" });
    expect(patch.status).to.equal(403);
  });

  it("refuses a blocked client at sign-in with the reason, and lets the lawyer app sign in to show its blocked screen", async () => {
    const client = await request(app).post("/api/auth/login").set("X-Client-App", "user").send({ email: email(clientId), password });
    expect(client.status).to.equal(409);
    expect(client.body.code).to.equal("ACCOUNT_BLOCKED");
    const lawyer = await request(app).post("/api/auth/login").send({ email: email(lawyerId), password }).expect(200);
    expect(lawyer.body.user.approvalStatus).to.equal("BLOCKED");
  });

  it("won't let an admin block their own account, which they couldn't then undo", async () => {
    const err = await AdminSvc.block(lawyerId, lawyerId).catch((e) => e);
    expect(err.statusCode).to.equal(403);
    expect(err.message).to.equal("You can't block your own account");
  });

  it("lets the account back in once it is unblocked", async () => {
    await setStatus(lawyerId, "ACTIVE");
    await setStatus(clientId, "ACTIVE");
    await request(app).get("/api/client/cases").set(auth(clientId)).expect((res) => expect(res.status).to.not.equal(403));
    await request(app).post("/api/auth/login").set("X-Client-App", "user").send({ email: email(clientId), password }).expect(200);
  });
});
