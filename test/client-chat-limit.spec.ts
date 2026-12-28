/** No site's chat takes credits, so every client's chat is bounded by a per-account rate limit
 * (#291, then every site). The limiter alone, behind a small app that stands in for
 * requireClientAccount. */
import { expect } from "chai";
import { describe, it } from "mocha";
import express from "express";
import request from "supertest";
import { chatLimiter } from "../src/routes/client.route";

function appFor(tenantCode: string, userId: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).user = { userId };
    (req as any).workspace = { organizationId: `org-${userId}`, ownerId: null, userId, role: "OWNER", tenantCode };
    next();
  });
  app.post("/messages", chatLimiter, (_req, res) => res.sendStatus(200));
  return app;
}

async function send(app: express.Express, times: number) {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await request(app).post("/messages")).status);
  return statuses;
}

describe("Client chat rate limit (#291)", () => {
  it("lets a KR client send 30 messages in ten minutes, then refuses with 429 CHAT_RATE_LIMITED", async () => {
    const app = appFor("KR", "kr-limit-user-1");
    const statuses = await send(app, 30);
    expect(statuses.every((s) => s === 200)).to.equal(true);
    const refused = await request(app).post("/messages");
    expect(refused.status).to.equal(429);
    expect(refused.body.code).to.equal("CHAT_RATE_LIMITED");
  });

  it("counts each KR account on its own", async () => {
    await send(appFor("KR", "kr-limit-user-2"), 30);
    expect((await request(appFor("KR", "kr-limit-user-3")).post("/messages")).status).to.equal(200);
  });

  it("limits a UK client the same way", async () => {
    const app = appFor("UK", "uk-limit-user-1");
    const statuses = await send(app, 30);
    expect(statuses.every((s) => s === 200)).to.equal(true);
    expect((await request(app).post("/messages")).status).to.equal(429);
  });
});
