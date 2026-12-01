import { randomUUID } from "crypto";
import { expect } from "chai";
import { before, after, describe, it } from "mocha";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { ACCESS_TOKEN_SECRET } from "../src/config";

describe("Admin tenant support and model routing", () => {
  const sites = ["KR", "PH", "UK"] as const;
  const adminId = randomUUID();
  const marker = adminId.slice(0, 8);
  const auth = { Authorization: `Bearer ${jwt.sign({ userId: adminId }, ACCESS_TOKEN_SECRET)}` };
  const tickets = { KR: randomUUID(), PH: randomUUID(), UK: randomUUID() };
  const path = (site: string) => `/api/admin/tenants/${site}`;
  const siteOrigin = (site: string) => `https://${site.toLowerCase()}-client.ilovelawyer.com`;
  let previousOverrides: Awaited<ReturnType<typeof prisma.tenantPersonaRoutingOverride.findMany>>;

  before(async () => {
    await prisma.user.create({ data: { id: adminId, email: `${adminId}@example.com`, username: adminId, role: "ADMIN" } });
    await prisma.supportTicket.createMany({ data: sites.map(site => ({
      id: tickets[site], tenantCode: site, email: `${marker}-${site}@example.com`, source: "SIGNED_OUT", context: {},
    })) });
    previousOverrides = await prisma.tenantPersonaRoutingOverride.findMany({ where: { persona: "auto" } });
  });

  after(async () => {
    await prisma.supportTicket.deleteMany({ where: { id: { in: Object.values(tickets) } } });
    await prisma.supportOutcome.deleteMany({ where: { flowId: { startsWith: marker } } });
    await prisma.tenantPersonaRoutingOverride.deleteMany({ where: { persona: "auto" } });
    for (const { toolOverrides, ...row } of previousOverrides) {
      await prisma.tenantPersonaRoutingOverride.create({ data: { ...row, ...(toolOverrides ? { toolOverrides: toolOverrides as object } : {}) } });
    }
    await prisma.user.deleteMany({ where: { id: adminId } });
  });

  it("limits inbox counts, detail and actions to the selected site", async () => {
    for (const site of sites) {
      const { body } = await request(app).get(`${path(site)}/support/tickets`).query({ q: marker }).set(auth).expect(200);
      expect(body.total).to.equal(1);
      expect(body.data.map((t: { id: string }) => t.id)).to.deep.equal([tickets[site]]);
      const other = site === "KR" ? "PH" : "KR";
      const url = `${path(site)}/support/tickets/${tickets[other]}`;
      await request(app).get(url).set(auth).expect(404);
      await request(app).post(`${url}/replies`).set(auth).send({ body: "Checking a reply" }).expect(404);
      await request(app).post(`${url}/resolve`).set(auth).expect(404);
      await request(app).post(`${url}/reopen`).set(auth).expect(404);
    }
    expect(await prisma.supportTicket.count({ where: { id: { in: Object.values(tickets) }, status: "OPEN" } })).to.equal(3);
    expect(await prisma.supportTicketMessage.count({ where: { ticketId: { in: Object.values(tickets) } } })).to.equal(0);
  });

  it("attributes public outcome events to the site whose report will count them", async () => {
    for (const site of sites) {
      await request(app).post("/api/support/outcomes").set("Origin", siteOrigin(site)).send({
        events: [{ kind: "FLOW_STARTED", flowId: `${marker}-${site}` }],
      }).expect(204);
    }
    for (const site of sites) {
      const { body } = await request(app).get(`${path(site)}/support/report`).set(auth)
        .query({ from: new Date(Date.now() - 3600000).toISOString(), to: new Date(Date.now() + 3600000).toISOString() }).expect(200);
      expect(body.flows.map((f: { flowId: string }) => f.flowId).filter((id: string) => id.startsWith(marker))).to.deep.equal([`${marker}-${site}`]);
    }
  });

  it("allows a different pin for the same persona in each market and enforces the KR client guard", async () => {
    for (const site of sites) {
      await request(app).patch(`${path(site)}/persona-routing/auto`).set(auth)
        .send({ routingMode: "MANUAL", manualPinnedModel: `test-${site}` }).expect(200);
    }
    for (const site of sites) {
      const { body } = await request(app).get(`${path(site)}/persona-routing`).set(auth).expect(200);
      expect(body.overrides.find((r: { persona: string }) => r.persona === "auto").manualPinnedModel).to.equal(`test-${site}`);
      expect(body.availablePersonas).to.include(site === "KR" ? "intake_kr" : "intake");
    }
    await request(app).patch(`${path("PH")}/persona-routing/legal_kr`).set(auth).send({ routingMode: "AUTO" }).expect(400);
    await request(app).patch(`${path("KR")}/persona-routing/intake_kr`).set(auth)
      .send({ routingMode: "MANUAL", manualPinnedModel: "deepseek-reasoner" }).expect(400);
  });
});
