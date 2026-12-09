/** KR's chat takes no credits, so it is bounded by a per-account rate limit instead (#291). Other
 * sites are bounded by their credits, so the limit skips them. The limiter alone, behind a small
 * app that stands in for requireClientAccount. */
import { expect } from "chai";
import { describe, it } from "mocha";
import express from "express";
import request from "supertest";
import { krChatLimiter } from "../src/routes/client.route";

function appFor(tenantCode: string, userId: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).user = { userId };
    (req as any).workspace = { organizationId: `org-${userId}`, ownerId: null, userId, role: "OWNER", tenantCode };
    next();
  });
  app.post("/messages", krChatLimiter, (_req, res) => res.sendStatus(200));
  return app;
}

async function send(app: express.Express, times: number) {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await request(app).post("/messages")).status);
  return statuses;
}

describe("KR chat rate limit (#291)", () => {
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

  it("never limits a UK client, whose credits bound the chat", async () => {
    const statuses = await send(appFor("UK", "uk-limit-user-1"), 35);
    expect(statuses.every((s) => s === 200)).to.equal(true);
  });
});
