import { randomUUID } from "crypto";
import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import prisma from "../src/lib/prisma";
import { deliverPrivacyComplaint, privacyComplaintSummary, retryPrivacyComplaintMail, submitPrivacyComplaint } from "../src/services/privacy-complaint.service";
import * as mailer from "../src/utils/mailer";

const DAY = 86400000;
const endpoint = "/api/users/me/privacy-complaints";
const accounts = [
  ["UK", "USER"], ["UK", "LAWYER"], ["PH", "USER"], ["PH", "LAWYER"], ["KR", "USER"], ["UK", "ADMIN"],
] as const;

describe("Privacy complaints", () => {
  const users = accounts.map(() => randomUUID());
  const email = (i: number) => `${users[i]}@example.com`;
  const auth = (i: number) => ({ Authorization: `Bearer ${jwt.sign({ userId: users[i] }, ACCESS_TOKEN_SECRET)}` });
  const incoming = { message: "A private fixture narrative", requestId: randomUUID() };
  const mailbox = "privacy-dpo@example.test";
  const delivered: Parameters<typeof mailer.sendEmail>[0][] = [];
  const capture: typeof mailer.sendEmail = async mail => { delivered.push(mail); return "accepted"; };
  const originalTransport = mailer.sendEmail;
  const originalMailbox = process.env.PH_PRIVACY_COMPLAINT_INBOX;
  const details = (id: string) => prisma.supportTicket.findUniqueOrThrow({ where: { id } });
  const receipt = (i: number) => request(app).post(endpoint).set(auth(i)).send(incoming);

  before(async () => {
    process.env.PH_PRIVACY_COMPLAINT_INBOX = mailbox;
    Object.assign(mailer, { sendEmail: capture });
    for (const [i, [site, role]] of accounts.entries()) {
      const tenant = await prisma.tenant.upsert({ where: { code: site }, update: {}, create: { code: site, name: site } });
      await prisma.user.create({ data: { id: users[i], email: email(i), username: users[i], role, tenantId: tenant.id } });
    }
  });
  after(async () => {
    Object.assign(mailer, { sendEmail: originalTransport });
    if (originalMailbox === undefined) delete process.env.PH_PRIVACY_COMPLAINT_INBOX;
    else process.env.PH_PRIVACY_COMPLAINT_INBOX = originalMailbox;
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("files from both roles in both markets, sends receipts, routes only PH, and keeps narratives out of email", async () => {
    for (const i of [0, 1, 2, 3]) {
      const [site, role] = accounts[i];
      const { body } = await receipt(i).expect(201);
      expect(Date.parse(body.dueAt) - Date.parse(body.receivedAt)).to.equal(30 * DAY);
      // Submission responds as soon as the ticket commits. Wait for the captured mail and its delivery record.
      let row = await details(body.id);
      for (let attempt = 0; attempt < 100 && (!row.privacyAcknowledgedAt || (site === "PH" && !row.privacyRoutedAt)); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        row = await details(body.id);
      }
      const path = `/api/admin/tenants/${site}/support/tickets`;
      const admin = (await request(app).get(`${path}/${body.id}`).set(auth(5)).expect(200)).body;
      expect(admin.privacyComplaint).to.include({ acknowledgementStatus: "ACKNOWLEDGED", routingStatus: site === "PH" ? "SENT" : "NOT_REQUIRED", requesterRole: role === "USER" ? "CLIENT" : "LAWYER" });
      expect(admin.privacyComplaint.acknowledgedAt).to.be.a("string");
      expect(admin.messages.map((m: { body: string }) => m.body)).to.deep.equal([incoming.message]);
      const list = (await request(app).get(path).set(auth(5)).query({ q: email(i) }).expect(200)).body;
      expect(list.data[0].privacyComplaint).to.deep.equal(admin.privacyComplaint);
      expect(list.data[0].firstMessage).not.to.include(incoming.message);
      const mails = delivered.filter(mail => mail.messageId?.includes(body.id));
      expect(mails.map(mail => mail.to)).to.have.members(site === "PH" ? [email(i), mailbox] : [email(i)]);
      expect(JSON.stringify(mails)).not.to.include(incoming.message);
      await request(app).get(`/api/admin/tenants/KR/support/tickets/${body.id}`).set(auth(5)).expect(404);
      await request(app).get(`/api/admin/support/tickets/${body.id}`).set(auth(5)).expect(404);
      expect((await receipt(i).expect(201)).body).to.deep.equal(body);
    }
  });

  it("requires a supported signed-in account and rejects spoofed fields and empty messages", async () => {
    await request(app).post(endpoint).send(incoming).expect(401);
    await receipt(4).expect(403);
    await receipt(5).expect(403);
    await request(app).post(endpoint).set(auth(0)).send({ ...incoming, tenantCode: "PH", email: "someone@example.test" }).expect(400);
    await request(app).post(endpoint).set(auth(0)).send({ ...incoming, message: "  " }).expect(400);
  });

  it("flags pending acknowledgements at day 28 and day 30 and retries missing routing and failed acknowledgement", async () => {
    delete process.env.PH_PRIVACY_COMPLAINT_INBOX;
    const base = new Date("2026-01-01T00:00:00Z");
    const input = { ...incoming, requestId: randomUUID() };
    const [a, b] = await Promise.all([submitPrivacyComplaint(users[2], input, base), submitPrivacyComplaint(users[2], input, base)]);
    expect(a.id).to.equal(b.id);
    await deliverPrivacyComplaint(a.id, base, async () => { throw Error("synthetic failure"); });
    const row = await details(a.id);
    expect(row.privacyAcknowledgedAt).to.equal(null);
    expect(row.privacyRoutedAt).to.equal(null);
    for (const [day, status] of [[27, "PENDING"], [28, "DUE_SOON"], [30, "OVERDUE"]] as const) {
      expect(privacyComplaintSummary(row, new Date(+base + day * DAY))).to.include({ acknowledgementStatus: status, routingStatus: "PENDING" });
    }
    process.env.PH_PRIVACY_COMPLAINT_INBOX = mailbox;
    const retryTime = new Date(+base + DAY);
    await Promise.all([retryPrivacyComplaintMail(retryTime, capture), retryPrivacyComplaintMail(retryTime, capture)]);
    await retryPrivacyComplaintMail(retryTime, capture);
    expect(delivered.filter(mail => mail.messageId?.includes(a.id)).map(mail => mail.to)).to.have.members([email(2), mailbox]);
    expect(privacyComplaintSummary(await details(a.id), retryTime)).to.include({ acknowledgementStatus: "ACKNOWLEDGED", routingStatus: "SENT" });
  });
});
