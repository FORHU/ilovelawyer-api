import { randomUUID } from "crypto";
import { expect } from "chai";
import { before, after, describe, it } from "mocha";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { ACCESS_TOKEN_SECRET, CHAT_WONDER_API_KEY } from "../src/config";

describe("Admin tenant support and model routing", () => {
  const sites = ["KR", "PH", "UK"] as const;
  const adminId = randomUUID();
  const marker = adminId.slice(0, 8);
  const auth = { Authorization: `Bearer ${jwt.sign({ userId: adminId }, ACCESS_TOKEN_SECRET)}` };
  const tickets = { KR: randomUUID(), PH: randomUUID(), UK: randomUUID() };
  const path = (site: string) => `/api/admin/tenants/${site}`;
  const siteOrigin = (site: string) => `https://${site.toLowerCase()}-client.ilovelawyer.com`;
  const testedPersonas = ["auto", "intake_ph", "intake_kr", "intake", "legal_kr", "legal", "legal_uk"];
  let previousOverrides: Awaited<ReturnType<typeof prisma.tenantPersonaRoutingOverride.findMany>>;

  before(async () => {
    await prisma.user.create({ data: { id: adminId, email: `${adminId}@example.com`, username: adminId, role: "ADMIN" } });
    await prisma.supportTicket.createMany({ data: sites.map(site => ({
      id: tickets[site], tenantCode: site, email: `${marker}-${site}@example.com`, source: "SIGNED_OUT", context: {},
    })) });
    previousOverrides = await prisma.tenantPersonaRoutingOverride.findMany({ where: { persona: { in: testedPersonas } } });
  });

  after(async () => {
    await prisma.supportTicket.deleteMany({ where: { id: { in: Object.values(tickets) } } });
    await prisma.supportOutcome.deleteMany({ where: { flowId: { startsWith: marker } } });
    await prisma.tenantPersonaRoutingOverride.deleteMany({ where: { persona: { in: testedPersonas } } });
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

  it("allows a different pin for each market's intake persona and keeps auto out of the picker", async () => {
    const pins = { KR: "gpt-5.6-luna", PH: "gpt-6-luna", UK: "gpt-6-astra" };
    const intakePersonaBySite = { KR: "intake_kr", PH: "intake_ph", UK: "intake" };
    // An old admin-created row must not turn the untagged fallback back into a visible,
    // editable persona after the picker stopped offering it.
    await prisma.tenantPersonaRoutingOverride.upsert({
      where: { tenantCode_persona: { tenantCode: "PH", persona: "auto" } },
      create: { tenantCode: "PH", persona: "auto", routingMode: "MANUAL", manualPinnedModel: "gpt-6-luna" },
      update: { routingMode: "MANUAL", manualPinnedModel: "gpt-6-luna" },
    });
    for (const site of sites) {
      await request(app).patch(`${path(site)}/persona-routing/${intakePersonaBySite[site]}`).set(auth)
        .send({ routingMode: "MANUAL", manualPinnedModel: pins[site] }).expect(200);
    }
    for (const site of sites) {
      const { body } = await request(app).get(`${path(site)}/persona-routing`).set(auth).expect(200);
      expect(body.overrides.find((r: { persona: string }) => r.persona === intakePersonaBySite[site]).manualPinnedModel).to.equal(pins[site]);
      expect(body.availablePersonas).to.include(intakePersonaBySite[site]);
      // "auto" is the generic untagged-chat fallback, not a real tenant-specific persona --
      // it must not be offered as an override target, and a write to it is rejected.
      expect(body.availablePersonas).not.to.include("auto");
      expect(body.overrides.map((r: { persona: string }) => r.persona)).not.to.include("auto");
    }
    await request(app).patch(`${path("PH")}/persona-routing/auto`).set(auth)
      .send({ routingMode: "MANUAL", manualPinnedModel: "test-auto" }).expect(400);
    const { body: snapshot } = await request(app).get("/api/persona-routing?tenantScoped=1")
      .set("x-api-key", CHAT_WONDER_API_KEY).expect(200);
    expect(snapshot.tenantOverrides.map((r: { tenantCode: string; persona: string }) => `${r.tenantCode}:${r.persona}`))
      .not.to.include("PH:auto");
    await request(app).patch(`${path("PH")}/persona-routing/legal_kr`).set(auth).send({ routingMode: "AUTO" }).expect(400);
    await request(app).patch(`${path("KR")}/persona-routing/intake_kr`).set(auth)
      .send({ routingMode: "MANUAL", manualPinnedModel: "deepseek-reasoner" }).expect(400);
  });

  it("rejects DeepSeek pins and tools for every Korean persona, and for UK too", async () => {
    for (const persona of ["intake_kr", "legal_kr"]) {
      const route = `${path("KR")}/persona-routing/${persona}`;
      await request(app).patch(route).set(auth).send({ routingMode: "MANUAL", manualPinnedModel: "deepseek-chat" }).expect(400);
      await request(app).patch(route).set(auth).send({ routingMode: "AUTO", toolOverrides: { digest: "DeepSeek/DeepSeek-Reasoner" } }).expect(400);
    }
    for (const persona of ["intake", "legal_uk"]) {
      const route = `${path("UK")}/persona-routing/${persona}`;
      await request(app).patch(route).set(auth).send({ routingMode: "MANUAL", manualPinnedModel: "deepseek-chat" }).expect(400);
    }
    await request(app).patch("/api/admin/persona-routing/legal_kr").set(auth)
      .send({ routingMode: "MANUAL", manualPinnedModel: "deepseek-chat" }).expect(400);
  });

  it("returns an effective safe KR override to Admin and ChatWonder when an old pin or tool selects DeepSeek", async () => {
    const tools = { stale: "deepseek-reasoner", kept: "gpt-5.6-luna" };
    const personaBySite = { KR: "legal_kr", PH: "legal", UK: "legal_uk" };
    for (const site of sites) {
      const persona = personaBySite[site];
      const data = { routingMode: "MANUAL" as const, manualPinnedModel: "deepseek-chat", toolOverrides: tools };
      if (site === "KR" || site === "UK") {
        await prisma.tenantPersonaRoutingOverride.upsert({
          where: { tenantCode_persona: { tenantCode: site, persona } },
          create: { tenantCode: site, persona, ...data }, update: data,
        });
      } else {
        await request(app).patch(`${path(site)}/persona-routing/${persona}`).set(auth).send(data).expect(200);
      }
    }
    const { body: snapshot } = await request(app).get("/api/persona-routing?tenantScoped=1")
      .set("x-api-key", CHAT_WONDER_API_KEY).expect(200);
    for (const site of sites) {
      const { body } = await request(app).get(`${path(site)}/persona-routing`).set(auth).expect(200);
      const adminRow = body.overrides.find((r: { persona: string }) => r.persona === personaBySite[site]);
      const polledRow = snapshot.tenantOverrides.find((r: { tenantCode: string; persona: string }) => r.tenantCode === site && r.persona === personaBySite[site]);
      const blocked = site === "KR" || site === "UK";
      for (const row of [adminRow, polledRow]) {
        expect(row.routingMode).to.equal(blocked ? "AUTO" : "MANUAL");
        expect(row.manualPinnedModel).to.equal(blocked ? null : "deepseek-chat");
        expect(row.toolOverrides).to.deep.equal(blocked ? { kept: "gpt-5.6-luna" } : tools);
      }
    }
  });
});
