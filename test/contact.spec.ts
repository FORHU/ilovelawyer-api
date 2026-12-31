import { expect } from "chai";
import request from "supertest";
import { describe, it, beforeEach, afterEach } from "mocha";
import app from "../src/app";
import * as mailerModule from "../src/utils/mailer";
import { DEFAULT_CONTACT_INBOX, sendContactMessage } from "../src/services/contact.service";
import { contactMessageSchema } from "../src/validation/contact.validation";

type Mail = Parameters<typeof mailerModule.sendEmail>[0];

const form = {
  name: "Jane Smith",
  email: "jane@smithlaw.co.uk",
  firm: "Smith Law",
  subject: "A question about plans",
  message: "Hello,\nDo you offer a plan for a firm of five?",
};

describe("the lawyer site's contact form", () => {
  describe("sendContactMessage", () => {
    it("emails the ilovelawyer inbox as plain text, with replies going to the visitor", async () => {
      const sent: Mail[] = [];
      expect(await sendContactMessage(form, "UK", async (mail) => (sent.push(mail), "ok"))).to.equal(true);
      expect(sent).to.have.length(1);
      expect(sent[0]).to.include({ to: DEFAULT_CONTACT_INBOX, replyTo: "jane@smithlaw.co.uk", subject: "Contact form: A question about plans (Jane Smith, UK)" });
      expect(sent[0].html).to.equal(undefined);
      for (const line of ["Name: Jane Smith", "Email: jane@smithlaw.co.uk", "Firm: Smith Law", "Site: UK", "Do you offer a plan for a firm of five?"]) {
        expect(sent[0].text).to.include(line);
      }
    });

    it("keeps the subject on one line, so the visitor can't add mail headers", async () => {
      const sent: Mail[] = [];
      await sendContactMessage({ ...form, subject: "Hi\r\nBcc: someone@example.com", firm: "" }, null, async (mail) => (sent.push(mail), "ok"));
      expect(sent[0].subject).to.equal("Contact form: Hi Bcc: someone@example.com (Jane Smith)");
      expect(sent[0].text).to.include("Firm: Not given");
      expect(sent[0].text).to.include("Site: Not known");
    });

    it("sends to CONTACT_INBOX when it's set", async () => {
      const before = process.env.CONTACT_INBOX;
      process.env.CONTACT_INBOX = "test-inbox@example.com";
      try {
        const sent: Mail[] = [];
        await sendContactMessage(form, "KR", async (mail) => (sent.push(mail), "ok"));
        expect(sent[0].to).to.equal("test-inbox@example.com");
      } finally {
        if (before === undefined) delete process.env.CONTACT_INBOX;
        else process.env.CONTACT_INBOX = before;
      }
    });

    it("drops a message with the honeypot filled in, sending nothing", async () => {
      const sent: Mail[] = [];
      expect(await sendContactMessage({ ...form, website: "https://spam.example" }, "PH", async (mail) => (sent.push(mail), "ok"))).to.equal(false);
      expect(sent).to.be.empty;
    });
  });

  describe("contactMessageSchema", () => {
    it("needs a name, a real email, a subject and a message; the firm is optional", () => {
      expect(contactMessageSchema.validate(form).error).to.equal(undefined);
      expect(contactMessageSchema.validate({ ...form, firm: "" }).error).to.equal(undefined);
      for (const missing of ["name", "email", "subject", "message"] as const) {
        const { [missing]: _, ...rest } = form;
        expect(contactMessageSchema.validate(rest).error, missing).to.not.equal(undefined);
      }
      expect(contactMessageSchema.validate({ ...form, email: "not-an-email" }).error).to.not.equal(undefined);
      expect(contactMessageSchema.validate({ ...form, message: "x".repeat(5001) }).error).to.not.equal(undefined);
    });
  });

  describe("POST /api/v1/contact", () => {
    let sent: Mail[];
    let realSend: typeof mailerModule.sendEmail;
    beforeEach(() => {
      sent = [];
      realSend = mailerModule.sendEmail;
      (mailerModule as any).sendEmail = async (mail: Mail) => (sent.push(mail), "ok");
    });
    afterEach(() => {
      (mailerModule as any).sendEmail = realSend;
    });

    it("sends the message without an account, and answers 202", async () => {
      const res = await request(app).post("/api/v1/contact").send(form);
      expect(res.status).to.equal(202);
      expect(sent).to.have.length(1);
      expect(sent[0]).to.include({ to: DEFAULT_CONTACT_INBOX, replyTo: form.email });
    });

    it("refuses an incomplete form with 400, sending nothing", async () => {
      const res = await request(app).post("/api/v1/contact").send({ ...form, email: "nope" });
      expect(res.status).to.equal(400);
      expect(sent).to.be.empty;
    });

    it("answers 502 CONTACT_SEND_FAILED when the mail server refuses", async () => {
      (mailerModule as any).sendEmail = async () => {
        throw new Error("SMTP down");
      };
      const res = await request(app).post("/api/v1/contact").send(form);
      expect(res.status).to.equal(502);
      expect(res.body.code).to.equal("CONTACT_SEND_FAILED");
    });
  });
});
