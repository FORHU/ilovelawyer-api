/** The anonymised brief lawyers see (#508): redactBrief takes out every party name, the client's
 * name and document names whatever the AI wrote, plus emails, phones and postcodes; the brief is
 * stored with a fingerprint and rewritten only when the case changes before a lawyer claims it.
 * Chat Wonder and the repositories are monkeypatched on their CommonJS module objects. No DB. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { redactBrief, redactionPeople, labelForDesignation, type RedactionContext } from "../src/utils/brief-redaction";
import ClientRequestBriefSvc, { BRIEF_FALLBACK_AFTER_MS, FALLBACK_BRIEF_FINGERPRINT, FALLBACK_BRIEF_SUMMARY, briefFingerprint, parseBriefReply, ukDay, urgencyFor } from "../src/services/client-request-brief.service";
import CaseAreaRepo from "../src/repositories/case-area.repository";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import * as chatWonder from "../src/utils/chatWonder";
import ClientRequestNotifySvc from "../src/services/client-request-notify.service";

const ctx: RedactionContext = {
  people: [
    { name: "Acme Logistics Ltd", label: labelForDesignation("Opposing party") },
    { name: "Sarah O'Neill", label: labelForDesignation("Witness") },
    { name: "John Smith", label: "the client" },
  ],
  documentNames: ["Employment contract 2023.pdf", "Payslips Jan-Aug.pdf"],
};

it("anonymises using the corrected role even when the original form says opposing party", () => {
  const people = redactionPeople([{ name: "Morgan Lane", designation: "Opposing party" }], [{ name: "Morgan Lane", kind: "client" }], "a person");
  expect(redactBrief("Morgan Lane wants the deposit returned.", { people, documentNames: [] })).to.equal("the client wants the deposit returned.");
});

describe("Anonymised case brief", () => {
  describe("redactBrief", () => {
    it("takes out every party's full name and the words that identify them", () => {
      const out = redactBrief("John Smith worked for Acme Logistics Ltd for 3 years. Acme dismissed Smith by text; Sarah O'Neill saw it.", ctx);
      for (const leak of ["John", "Smith", "Acme", "Logistics", "Sarah", "O'Neill"]) expect(out, leak).to.not.include(leak);
      expect(out).to.equal("the client worked for the other side for 3 years. the other side dismissed the client by text; a witness saw it.");
    });

    it("matches names whatever their case, but a lone word only when capitalised like a name", () => {
      expect(redactBrief("ACME LOGISTICS LTD refused.", ctx)).to.equal("the other side refused.");
      expect(redactBrief("The smith repaired the gate.", ctx)).to.equal("The smith repaired the gate.");
    });

    it("never takes out the generic parts of a company name on their own", () => {
      expect(redactBrief("The Ltd company accounts are late.", ctx)).to.equal("The Ltd company accounts are late.");
    });

    it("takes out document names, with or without the extension", () => {
      const out = redactBrief("See Employment contract 2023.pdf and the Payslips Jan-Aug.", ctx);
      expect(out).to.equal("See a document and the a document.");
    });

    it("takes out emails, UK phone numbers and postcodes, but keeps dates and money", () => {
      const out = redactBrief("Email j.smith@example.co.uk or call 07700 900123 / +44 20 7946 0958. Lives at LS1 4AP. Dismissed 2026-10-14, owed £12,500.", ctx);
      expect(out).to.equal("Email [email removed] or call [phone removed] / [phone removed]. Lives at [postcode removed]. Dismissed 2026-10-14, owed £12,500.");
    });
  });

  describe("parseBriefReply", () => {
    const now = new Date("2026-11-15T12:00:00Z");

    it("reads the JSON even with text around it, and checks each field", () => {
      expect(parseBriefReply('Here you go: {"summary": " A summary. ", "urgency": "SOON", "knownDeadline": "2026-12-01"} Thanks', now)).to.deep.equal({
        summary: "A summary.",
        urgency: "SOON",
        knownDeadline: "2026-12-01",
      });
      expect(parseBriefReply('{"summary": "x", "urgency": "ASAP", "knownDeadline": "next week"}', now)).to.deep.equal({ summary: "x", urgency: "ROUTINE", knownDeadline: null });
      expect(parseBriefReply('{"summary": ""}', now)).to.equal(null);
      expect(parseBriefReply("not json", now)).to.equal(null);
    });

    // #597: "the tribunal deadline is in about 2 months" came back as 2027-12-24, rated SOON.
    it("drops a deadline in the wrong year, and SOON with it", () => {
      const asOf = new Date("2026-10-23T10:00:00Z");
      expect(parseBriefReply('{"summary": "x", "urgency": "SOON", "knownDeadline": "2028-12-24"}', asOf)).to.deep.equal({ summary: "x", urgency: "SOON", knownDeadline: null });
      expect(parseBriefReply('{"summary": "x", "urgency": "SOON", "knownDeadline": "2025-01-10"}', asOf)!.knownDeadline).to.equal(null);
    });

    it("drops a date that doesn't exist", () => {
      expect(parseBriefReply('{"summary": "x", "urgency": "ROUTINE", "knownDeadline": "2026-02-30"}', now)!.knownDeadline).to.equal(null);
    });

    it("rates the urgency from a rough time when the client gave no date", () => {
      const reply = (urgency: string, days: unknown) => parseBriefReply(JSON.stringify({ summary: "x", urgency, knownDeadline: null, daysUntilDeadline: days }), now)!;
      expect(reply("SOON", 60)).to.deep.equal({ summary: "x", urgency: "ROUTINE", knownDeadline: null }); // "in about two months"
      expect(reply("ROUTINE", 14).urgency).to.equal("SOON");
      expect(reply("ROUTINE", 3).urgency).to.equal("URGENT");
      expect(reply("SOON", "soon").urgency).to.equal("SOON"); // not a number: the AI's own label
      expect(reply("SOON", 5000).urgency).to.equal("SOON"); // implausible: ignored
    });

    it("prefers the client's date over the rough count", () => {
      const reply = parseBriefReply('{"summary": "x", "urgency": "ROUTINE", "knownDeadline": "2026-11-20", "daysUntilDeadline": 90}', now)!;
      expect(reply.urgency).to.equal("URGENT");
    });

    it("rates the urgency from the deadline, not the AI's label", () => {
      const reply = (urgency: string, deadline: string) => parseBriefReply(`{"summary": "x", "urgency": "${urgency}", "knownDeadline": "${deadline}"}`, now)!.urgency;
      expect(reply("SOON", "2027-03-01")).to.equal("ROUTINE"); // months away
      expect(reply("ROUTINE", "2026-11-20")).to.equal("URGENT"); // 5 days
      expect(reply("ROUTINE", "2026-11-10")).to.equal("URGENT"); // passed
      expect(reply("ROUTINE", "2026-12-10")).to.equal("SOON"); // 25 days
    });
  });

  describe("urgencyFor", () => {
    it("keeps the AI's rating when there's no deadline", () => {
      expect(urgencyFor("SOON", null)).to.equal("SOON");
      expect(urgencyFor("URGENT", null)).to.equal("URGENT");
    });

    it("keeps URGENT with a later deadline: the AI may know of something sooner", () => {
      expect(urgencyFor("URGENT", 25)).to.equal("URGENT");
      expect(urgencyFor("URGENT", 100)).to.equal("URGENT");
    });

    it("counts 7 and 30 days inclusive", () => {
      expect(urgencyFor("ROUTINE", 7)).to.equal("URGENT");
      expect(urgencyFor("ROUTINE", 8)).to.equal("SOON");
      expect(urgencyFor("ROUTINE", 30)).to.equal("SOON");
      expect(urgencyFor("SOON", 31)).to.equal("ROUTINE");
      expect(urgencyFor("ROUTINE", -2)).to.equal("URGENT");
    });
  });

  describe("ukDay", () => {
    it("is the UK date, so just after midnight in summer time is already the next day", () => {
      expect(ukDay(new Date("2026-07-01T23:30:00Z"))).to.equal("2026-07-02");
      expect(ukDay(new Date("2026-12-01T23:30:00Z"))).to.equal("2026-12-01");
    });
  });

  describe("briefFingerprint", () => {
    const base = {
      note: "",
      case: { caseName: "x", caseAreas: ["EMPLOYMENT"], clientCaseAreas: ["EMPLOYMENT", "CONSUMER"], ukJurisdiction: null, jurisdiction: null, clientSide: null, parties: [], documents: [] },
    } as any;

    it("changes when the client changes their picks, but not when Jev settles on other areas", () => {
      const before = briefFingerprint(base, null);
      expect(briefFingerprint({ ...base, case: { ...base.case, caseAreas: ["FAMILY"] } }, null)).to.equal(before);
      expect(briefFingerprint({ ...base, case: { ...base.case, clientCaseAreas: ["EMPLOYMENT"] } }, null)).to.not.equal(before);
    });
  });

  describe("ClientRequestBriefSvc", () => {
    const originals = {
      findForBrief: ClientRequestRepo.findForBrief,
      saveBrief: ClientRequestRepo.saveBrief,
      findBriefless: ClientRequestRepo.findBriefless,
      listMessages: IntakeChatRepo.listByCase,
      rest: chatWonder.callChatWonderRest,
      session: chatWonder.getChatWonderSessionId,
      announce: ClientRequestNotifySvc.announceInBackground,
      intakeFind: ClientIntakeRepo.find,
    };
    let announced: string[];
    let source: any;
    let messages: any[];
    let saved: any[];
    let aiReply: string | Error;
    let aiCalls: number;
    let prompts: string[];

    beforeEach(() => {
      messages = [
        { id: "m1", role: "user", content: "Acme Logistics Ltd fired me by text. My manager John Smith signed it.", createdAt: new Date("2026-10-20T09:00:00Z") },
        { id: "m2", role: "assistant", content: "That may be unfair dismissal.", createdAt: new Date("2026-10-20T09:00:05Z") },
      ];
      source = {
        id: "req-1",
        status: "REQUESTED",
        claims: [],
        caseId: "case-1",
        clientId: "client-1",
        note: "Please call me on 07700 900123, ask for John Smith.",
        brief: null,
        briefFingerprint: null,
        client: { name: "John Smith", username: "john.smith.1234" },
        case: {
          caseName: "Smith v Acme",
          caseAreas: ["EMPLOYMENT"],
          ukJurisdiction: "England and Wales",
          jurisdiction: "Leeds",
          clientSide: "CLAIMANT",
          parties: [{ name: "Acme Logistics Ltd", designation: "Opposing party" }],
          documents: [{ id: "d1", name: "Dismissal letter.pdf" }],
          consultations: [{ id: "cons-1" }],
        },
      };
      saved = [];
      aiCalls = 0;
      prompts = [];
      announced = [];
      (ClientRequestNotifySvc as any).announceInBackground = (id: string) => announced.push(id);
      // The AI "slips" and names everyone: the stored brief must not.
      aiReply = '{"summary": "John Smith was dismissed by Acme Logistics Ltd by text after 3 years; see Dismissal letter.pdf. He wants compensation.", "urgency": "SOON", "knownDeadline": null}';
      (ClientRequestRepo as any).findForBrief = async () => source;
      (ClientRequestRepo as any).saveBrief = async (_id: string, data: any) => {
        saved.push(data);
        if (data.brief) Object.assign(source, { brief: data.brief, briefFingerprint: data.briefFingerprint });
      };
      (IntakeChatRepo as any).listByCase = async () => messages;
      // No intake run yet for any case in this file's fixtures — ClientRequestBriefSvc folds
      // CaseClientIntake.fingerprint into briefFingerprint and CaseIntake into brief.intake
      // (ADR 0018); stubbed here the same way every other repo in this file is, with nothing
      // live behind it.
      (ClientIntakeRepo as any).find = async () => null;
      (chatWonder as any).getChatWonderSessionId = async () => "session-1";
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        aiCalls++;
        prompts.push(prompt);
        if (aiReply instanceof Error) throw aiReply;
        return { response: aiReply };
      };
    });
    afterEach(() => {
      (ClientRequestRepo as any).findForBrief = originals.findForBrief;
      (ClientRequestRepo as any).saveBrief = originals.saveBrief;
      (ClientRequestRepo as any).findBriefless = originals.findBriefless;
      (IntakeChatRepo as any).listByCase = originals.listMessages;
      (chatWonder as any).callChatWonderRest = originals.rest;
      (chatWonder as any).getChatWonderSessionId = originals.session;
      (ClientRequestNotifySvc as any).announceInBackground = originals.announce;
      (ClientIntakeRepo as any).find = originals.intakeFind;
    });

    it("announces the request to its lawyers once there's a brief for them to read (#510)", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      expect(announced).to.deep.equal(["req-1"]);
    });

    it("tells the AI today's date and when each message was sent (#597)", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      expect(prompts[0]).to.include(`Today's date is ${ukDay(new Date())}.`);
      expect(prompts[0]).to.include("Client (2026-10-20): ");
      expect(prompts[0]).to.include("AI (2026-10-20): That may be unfair dismissal.");
      expect(prompts[0]).to.include("Never work out a date yourself.");
    });

    it("announces nothing when the brief couldn't be written", async () => {
      aiReply = new Error("AI down");
      await ClientRequestBriefSvc.generate("req-1");
      expect(announced).to.deep.equal([]);
    });

    it("stores a brief with no party name, client name, document name or phone number, even when the AI wrote them", async () => {
      const brief = await ClientRequestBriefSvc.generate("req-1");
      const stored = JSON.stringify(saved[0].brief);
      for (const leak of ["John", "Smith", "Acme", "Logistics", "Dismissal letter", "07700"]) expect(stored, leak).to.not.include(leak);
      expect(brief).to.deep.include({ caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON", knownDeadline: null });
      expect(brief!.summary).to.equal("the client was dismissed by the other side by text after 3 years; see a document. He wants compensation.");
      expect(brief!.clientNote).to.equal("Please call me on [phone removed], ask for the client.");
      expect(saved[0].briefFingerprint).to.match(/^[0-9a-f]{64}$/);
    });

    it("lists every case type the client picked, not just the ones Jev settled on (#993)", async () => {
      const original = CaseAreaRepo.list;
      (CaseAreaRepo as any).list = async () => [
        { code: "EMPLOYMENT", name: "Employment" },
        { code: "CONSUMER", name: "Consumer" },
        { code: "FAMILY", name: "Family" },
      ];
      try {
        source.case.caseAreas = ["EMPLOYMENT"];
        source.case.clientCaseAreas = ["EMPLOYMENT", "CONSUMER", "FAMILY"];
        const brief = await ClientRequestBriefSvc.generate("req-1");
        expect(brief!.caseAreas).to.deep.equal(["Employment", "Consumer", "Family"]);
        expect(prompts[0]).to.include("Type of problem: Employment, Consumer, Family");
      } finally {
        (CaseAreaRepo as any).list = original;
      }
    });

    it("stores the failure and keeps going when the AI's reply is unusable", async () => {
      aiReply = "Sorry, I can't help with that.";
      expect(await ClientRequestBriefSvc.generate("req-1")).to.equal(null);
      expect(saved[0]).to.have.property("briefError");
    });

    it("reuses the brief while the case is unchanged", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      await ClientRequestBriefSvc.current("req-1");
      expect(aiCalls).to.equal(1);
    });

    it("withdraws an open brief after the same document is re-extracted, including when the rewrite fails", async () => {
      source.case.documents[0].extractionRevision = "receipt-v1";
      aiReply = JSON.stringify({ summary: "The receipt total was £137.", urgency: "ROUTINE", knownDeadline: null });
      await ClientRequestBriefSvc.generate("req-1");
      expect((await ClientRequestBriefSvc.current("req-1", false))?.summary).to.equal("The receipt total was £137.");
      source.case.documents[0].extractionRevision = "receipt-v2";
      aiReply = new Error("Reader unavailable");
      expect(await ClientRequestBriefSvc.current("req-1", false)).to.be.null;
      expect(aiCalls).to.equal(1);
      const current = await ClientRequestBriefSvc.current("req-1");
      expect(current?.summary).to.equal(FALLBACK_BRIEF_SUMMARY);
      expect(aiCalls).to.equal(2);
    });

    it("writes it again when the case changes before a lawyer claims it", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      messages.push({ id: "m3", role: "user", content: "I want my job back." });
      await ClientRequestBriefSvc.current("req-1");
      expect(aiCalls).to.equal(2);
    });

    it("leaves it alone while a lawyer is on the request, though it stays ROUTED (several lawyers)", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      source.status = "ROUTED";
      source.claims = [{ id: "claim-1" }];
      messages.push({ id: "m3", role: "user", content: "Another detail." });
      await ClientRequestBriefSvc.current("req-1");
      expect(aiCalls).to.equal(1);
    });

    it("writes it again once the last lawyer has left", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      source.status = "ROUTED";
      source.claims = [];
      messages.push({ id: "m3", role: "user", content: "Another detail." });
      await ClientRequestBriefSvc.current("req-1");
      expect(aiCalls).to.equal(2);
    });

    it("leaves it alone once a lawyer has claimed the request", async () => {
      await ClientRequestBriefSvc.generate("req-1");
      source.status = "CLAIMED";
      messages.push({ id: "m3", role: "user", content: "Another detail." });
      await ClientRequestBriefSvc.current("req-1");
      expect(aiCalls).to.equal(1);
    });
    // #1054: a request is invisible to its lawyer until it has a brief, and only the lawyer's own
    // read of it used to try again, so one failed AI run hid it for its whole 24h.
    describe("a request the AI couldn't summarise", () => {
      const NOW = new Date("2026-12-03T10:00:00Z");
      let briefless: { id: string; routedAt: Date | null; createdAt: Date }[];
      let askedWith: { staleBefore: Date; now: Date }[];

      beforeEach(() => {
        source.status = "ROUTED";
        askedWith = [];
        briefless = [{ id: "req-1", routedAt: new Date(NOW.getTime() - 10 * 60_000), createdAt: new Date(NOW.getTime() - 10 * 60_000) }];
        (ClientRequestRepo as any).findBriefless = async (staleBefore: Date, now: Date) => (askedWith.push({ staleBefore, now }), briefless);
      });

      it("has the sweep ask the AI again, for requests untouched for 5 minutes", async () => {
        expect(await ClientRequestBriefSvc.retryDue(NOW)).to.equal(1);
        expect(askedWith).to.deep.equal([{ staleBefore: new Date(NOW.getTime() - 5 * 60_000), now: NOW }]);
        expect(aiCalls).to.equal(1);
        expect(saved[0].briefFingerprint).to.match(/^[0-9a-f]{64}$/);
        expect(announced).to.deep.equal(["req-1"]);
      });

      it("stores the failure and waits while the request is still young", async () => {
        aiReply = new Error("AI down");
        expect(await ClientRequestBriefSvc.retryDue(NOW)).to.equal(0);
        expect(saved).to.have.length(1);
        expect(saved[0]).to.have.property("briefError", "AI down");
        expect(announced).to.deep.equal([]);
      });

      it("sends it with a plain, redacted brief once it has waited long enough, and announces it", async () => {
        aiReply = new Error("AI down");
        briefless[0]!.routedAt = new Date(NOW.getTime() - BRIEF_FALLBACK_AFTER_MS);
        expect(await ClientRequestBriefSvc.retryDue(NOW)).to.equal(1);
        const fallback = saved.find((s) => s.brief)!;
        expect(fallback.briefFingerprint).to.equal(FALLBACK_BRIEF_FINGERPRINT);
        expect(fallback.briefGeneratedAt).to.be.instanceOf(Date);
        expect(fallback.brief).to.deep.include({ summary: FALLBACK_BRIEF_SUMMARY, caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "ROUTINE", knownDeadline: null });
        expect(fallback.brief.clientNote).to.equal("Please call me on [phone removed], ask for the client.");
        expect(announced).to.deep.equal(["req-1"]);
      });

      it("has the AI try again when a lawyer opens one sent with the plain brief", async () => {
        aiReply = new Error("AI down");
        briefless[0]!.routedAt = new Date(NOW.getTime() - BRIEF_FALLBACK_AFTER_MS);
        await ClientRequestBriefSvc.retryDue(NOW);
        aiReply = '{"summary": "Dismissed by text.", "urgency": "ROUTINE", "knownDeadline": null}';
        const brief = await ClientRequestBriefSvc.current("req-1");
        expect(aiCalls).to.equal(2);
        expect(brief!.summary).to.equal("Dismissed by text.");
      });

      it("keeps the plain brief when the AI still can't write one", async () => {
        aiReply = new Error("AI down");
        briefless[0]!.routedAt = new Date(NOW.getTime() - BRIEF_FALLBACK_AFTER_MS);
        await ClientRequestBriefSvc.retryDue(NOW);
        expect((await ClientRequestBriefSvc.current("req-1"))!.summary).to.equal(FALLBACK_BRIEF_SUMMARY);
      });

      it("goes on to the next request when one fails outright", async () => {
        briefless = [{ ...briefless[0]!, id: "req-broken" }, briefless[0]!];
        const findForBrief = (ClientRequestRepo as any).findForBrief;
        (ClientRequestRepo as any).findForBrief = async (id: string) => {
          if (id === "req-broken") throw new Error("database gone");
          return findForBrief(id);
        };
        expect(await ClientRequestBriefSvc.retryDue(NOW)).to.equal(1);
      });
    });
  });
});
