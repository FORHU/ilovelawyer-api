/** A client account (role USER) signs in only to the client app, but its session token is a plain
 * bearer token: the lawyer routers must refuse it themselves (requireLawyer), or a client could
 * open lawyer cases, chat and Studio on ilovelawyer's AI budget. Against the database. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";

describe("Lawyer routes refuse client accounts", () => {
  const clientId = crypto.randomUUID();
  const lawyerId = crypto.randomUUID();
  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "UK" }, update: {}, create: { code: "UK", name: "United Kingdom" } });
    await prisma.user.createMany({
      data: [
        { id: clientId, email: `lrc-client-${clientId}@example.com`, username: `lrc-client-${clientId}`, role: "USER", tenantId: tenant.id },
        { id: lawyerId, email: `lrc-lawyer-${lawyerId}@example.com`, username: `lrc-lawyer-${lawyerId}`, role: "LAWYER", tenantId: tenant.id },
      ],
    });
  });

  after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [clientId, lawyerId] } } });
  });

  const routes: [method: "get" | "post", path: string][] = [
    ["post", "/api/my-cases"],
    ["get", "/api/my-cases"],
    ["get", "/api/chat/session"],
    ["get", "/api/terminal/workspaces"],
    ["get", "/api/payment-plans"],
    ["get", "/api/organizations"],
    ["get", "/api/notes"],
    ["get", "/api/client-requests"],
    ["post", "/api/files/upload"],
    ["post", "/api/calendar/watch"],
  ];

  for (const [method, path] of routes) {
    it(`${method.toUpperCase()} ${path}: 403 LAWYER_ONLY for a client`, async () => {
      const res = await request(app)[method](path).set(auth(clientId)).send({});
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("LAWYER_ONLY");
    });
  }

  it("lets a lawyer through", async () => {
    for (const path of ["/api/my-cases", "/api/notes", "/api/organizations"]) {
      const res = await request(app).get(path).set(auth(lawyerId));
      expect(res.status, path).to.not.equal(403);
    }
  });

  it("leaves the client app's own routes alone", async () => {
    const res = await request(app).get("/api/users/me").set(auth(clientId));
    expect(res.status).to.equal(200);
  });
});
