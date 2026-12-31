/**
 * #929: a case photo that the structured evidence read gives nothing for gets the plain
 * description, and the AI that labels a document is shown the case's AI folders. axios is
 * stubbed, so there is no network; usage rows are captured.
 */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import axios from "axios";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import { categorizeDocument } from "../src/utils/chatWonder";
import { readCasePhoto } from "../src/services/document-extraction.service";
import { buildNotePrompt } from "../src/utils/client-evidence-plan";

describe("#929 photo reading and document labels", () => {
  let restore: Array<() => void> = [];
  let calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let replies: Record<string, unknown>;

  beforeEach(() => {
    calls = [];
    replies = {};
    const create = LlmUsageRepo.create;
    const post = axios.post;
    restore = [() => ((LlmUsageRepo as any).create = create), () => ((axios as any).post = post)];
    (LlmUsageRepo as any).create = async (data: object) => data;
    (axios as any).post = async (url: string, body: Record<string, unknown>) => {
      calls.push({ url, body });
      const key = Object.keys(replies).find((k) => url.endsWith(k));
      const reply = key ? replies[key] : undefined;
      if (reply instanceof Error) throw reply;
      return { data: reply ?? {} };
    };
  });

  afterEach(() => restore.forEach((fn) => fn()));

  const usage = { caseId: "case-1" };

  it("asks for a plain description when the evidence read gives nothing for a photo", async () => {
    replies["/extract-evidence-facts"] = { success: false, is_email_screenshot: false, facts: null, description: null };
    replies["/describe-image"] = { success: true, description: "Black mould on a bedroom ceiling." };
    const text = await readCasePhoto("k/mould.jpg", "mould.jpg", usage);
    expect(text).to.equal("Black mould on a bedroom ceiling.");
    expect(calls.map((c) => c.url.split("/").pop())).to.deep.equal(["extract-evidence-facts", "describe-image"]);
  });

  it("asks for a plain description when the facts are all empty", async () => {
    replies["/extract-evidence-facts"] = {
      success: true,
      is_email_screenshot: true,
      facts: { sender: null, date: "  ", amount: null, agreement: null },
      description: null,
    };
    replies["/describe-image"] = { success: true, description: "A damp patch on a wall." };
    expect(await readCasePhoto("k/wall.jpg", "wall.jpg", usage)).to.equal("A damp patch on a wall.");
    expect(calls).to.have.length(2);
  });

  it("asks for a plain description when the evidence read fails", async () => {
    replies["/extract-evidence-facts"] = new Error("timeout of 20000ms exceeded");
    replies["/describe-image"] = { success: true, description: "Mould around a window frame." };
    expect(await readCasePhoto("k/window.jpg", "window.jpg", usage)).to.equal("Mould around a window frame.");
  });

  it("keeps the facts of a message screenshot and asks nothing more", async () => {
    replies["/extract-evidence-facts"] = {
      success: true,
      is_email_screenshot: true,
      facts: { sender: "Agent", date: "2 Dec 2026", amount: null, agreement: "will send a contractor" },
      description: null,
    };
    const text = await readCasePhoto("k/reply.png", "reply.png", usage);
    expect(text).to.equal(
      "This is an email or message screenshot. Facts the AI read from it:\nSender: Agent\nDate: 2 Dec 2026\nWhat was agreed: will send a contractor",
    );
    expect(calls).to.have.length(1);
  });

  it("keeps the description of a photo and asks nothing more", async () => {
    replies["/extract-evidence-facts"] = { success: true, is_email_screenshot: false, facts: null, description: "A GCash receipt for PHP 5,000." };
    expect(await readCasePhoto("k/receipt.jpg", "receipt.jpg", usage)).to.equal("A GCash receipt for PHP 5,000.");
    expect(calls).to.have.length(1);
  });

  it("returns null when neither call describes the photo", async () => {
    replies["/extract-evidence-facts"] = { success: false };
    replies["/describe-image"] = { success: false, description: null };
    expect(await readCasePhoto("k/x.jpg", "x.jpg", usage)).to.equal(null);
  });

  it("sends the case's AI folders and that the file is an image when labelling", async () => {
    replies["/categorize-document"] = { success: true, category: "Photos" };
    const category = await categorizeDocument("Black mould.", "mould.jpg", usage, undefined, {
      existingCategories: ["Photos", "Payment Proof"],
      isImage: true,
    });
    expect(category).to.equal("Photos");
    expect(calls[0].body).to.include({ is_image: true });
    expect(calls[0].body.existing_categories).to.deep.equal(["Photos", "Payment Proof"]);
  });

  it("sends neither when there are no folders and it isn't an image", async () => {
    replies["/categorize-document"] = { success: true, category: "Contracts" };
    await categorizeDocument("Tenancy agreement", "lease.pdf", usage);
    expect(calls[0].body).to.not.have.property("existing_categories");
    expect(calls[0].body).to.not.have.property("is_image");
  });

  it("asks the note to name who must do something as the document does", () => {
    const prompt = buildNotePrompt({ name: "lease.pdf", category: "Contracts", content: "The Landlord shall keep the property in repair.", fills: null, story: "", language: "en" });
    expect(prompt).to.include("exactly as the document names them");
  });
});
