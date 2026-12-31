/** Starting a case's proof suggestions has its own per-account rate limit, and a refusal says why
 * with a code the client app reads (client#412). The limiter alone, behind a small app that stands
 * in for requireClientAccount. */
import { expect } from "chai";
import { describe, it } from "mocha";
import express from "express";
import request from "supertest";
import { evidenceLimiter } from "../src/routes/client.route";

function appFor(userId: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).user = { userId };
    next();
  });
  app.post("/evidence-suggestions", evidenceLimiter, (_req, res) => res.sendStatus(200));
  return app;
}

describe("Client evidence suggestions rate limit (client#412)", () => {
  it("allows 30 starts in ten minutes, then refuses with 429 EVIDENCE_RATE_LIMITED", async () => {
    const app = appFor("evidence-limit-user-1");
    for (let i = 0; i < 30; i++) expect((await request(app).post("/evidence-suggestions")).status).to.equal(200);
    const refused = await request(app).post("/evidence-suggestions");
    expect(refused.status).to.equal(429);
    expect(refused.body.code).to.equal("EVIDENCE_RATE_LIMITED");
    expect(refused.body.message).to.be.a("string");
  });

  it("counts each account on its own", async () => {
    const first = appFor("evidence-limit-user-2");
    for (let i = 0; i < 31; i++) await request(first).post("/evidence-suggestions");
    expect((await request(appFor("evidence-limit-user-3")).post("/evidence-suggestions")).status).to.equal(200);
  });
});
