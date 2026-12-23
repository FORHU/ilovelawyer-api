/** The chat prompt behind a reply's output (sourcePromptsFor), shared by Decisions and by edits applied
 * from the case chat, and how the History modal's sessions carry it. No DB: ChatRepo and the
 * manual-edit reads are monkeypatched. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { sourcePromptsFor } from "../src/utils/source-prompt";
import ChatRepo from "../src/repositories/chat.repository";
import CaseManualEditSvc from "../src/services/case-manual-edit.service";
import CaseManualEditRepo from "../src/repositories/case-manual-edit.repository";
import CaseChangeSummaryRepo from "../src/repositories/case-change-summary.repository";
import CaseAccess from "../src/utils/case-access";

type Patch = [object, string, unknown];
const restores: Patch[] = [];
function patch(patches: Patch[]) {
  for (const [target, key, value] of patches) {
    restores.push([target, key, (target as any)[key]]);
    (target as any)[key] = value;
  }
}
function restoreAll() {
  while (restores.length) {
    const [target, key, value] = restores.pop()!;
    (target as any)[key] = value;
  }
}

const at = (iso: string) => new Date(iso);
const messages: Record<string, { id: string; content: string; parentMessageId: string | null; consultationId: string; createdAt: Date }> = {
  "reply-1": { id: "reply-1", content: "Done.", parentMessageId: "ask-1", consultationId: "on-case", createdAt: at("2026-12-01T01:00:01Z") },
  "ask-1": { id: "ask-1", content: "Mark M. Reyes as adverse", parentMessageId: null, consultationId: "on-case", createdAt: at("2026-12-01T01:00:00Z") },
  "reply-2": { id: "reply-2", content: "Done.", parentMessageId: "ask-2", consultationId: "private", createdAt: at("2026-12-01T02:00:01Z") },
  "ask-2": { id: "ask-2", content: "My own notes chat", parentMessageId: null, consultationId: "private", createdAt: at("2026-12-01T02:00:00Z") },
  "reply-orphan": { id: "reply-orphan", content: "Done.", parentMessageId: "ask-deleted", consultationId: "on-case", createdAt: at("2026-12-01T03:00:00Z") },
};

describe("sourcePromptsFor", () => {
  let lookups: string[][];
  beforeEach(() => {
    lookups = [];
    patch([
      [ChatRepo, "findManyByIds", async (ids: string[]) => (lookups.push(ids), ids.flatMap((id) => (messages[id] ? [messages[id]] : [])))],
      [ChatRepo, "listConsultationIdsByCase", async () => [{ id: "on-case" }]],
    ]);
  });
  afterEach(restoreAll);

  it("finds the prompt behind each reply in two batched lookups", async () => {
    const prompts = await sourcePromptsFor(["reply-1", "reply-2", "reply-1"]);
    expect(lookups).to.deep.equal([["reply-1", "reply-2"], ["ask-1", "ask-2"]]);
    expect(prompts.get("reply-1")).to.deep.equal({
      messageId: "ask-1",
      consultationId: "on-case",
      content: "Mark M. Reyes as adverse",
      createdAt: at("2026-12-01T01:00:00Z"),
    });
    expect(prompts.get("reply-2")?.content).to.equal("My own notes chat");
  });

  it("leaves out a reply that is gone or whose prompt is gone", async () => {
    const prompts = await sourcePromptsFor(["reply-gone", "reply-orphan"]);
    expect([...prompts.keys()]).to.deep.equal([]);
  });

  it("for a case, only shows prompts asked in a consultation on that case", async () => {
    const prompts = await sourcePromptsFor(["reply-1", "reply-2"], "case-1");
    expect([...prompts.keys()]).to.deep.equal(["reply-1"]);
  });

  it("asks nothing when there are no replies", async () => {
    expect((await sourcePromptsFor([])).size).to.equal(0);
    expect(lookups).to.deep.equal([]);
  });
});

describe("History sessions with edits applied from chat", () => {
  const row = (id: string, sourceMessageId: string | null) => ({
    id,
    actorId: "ana",
    createdAt: at("2026-12-01T01:00:05Z"),
    pane: "witnesses",
    kind: "witness",
    itemId: "w1",
    action: "edited",
    label: "M. Reyes",
    changes: [{ field: "status", from: "READY", to: "ADVERSE" }],
    sourceMessageId,
    actor: { id: "ana", name: "Ana Cruz", username: "ana.user" },
  });

  beforeEach(() => {
    patch([
      [CaseAccess, "loadAccessibleCase", async () => ({ id: "case-1" })],
      [CaseChangeSummaryRepo, "dayBounds", async () => ({ start: at("2026-11-30T16:00:00Z"), end: at("2026-12-01T16:00:00Z") })],
      [CaseChangeSummaryRepo, "listTimes", async () => []],
      [ChatRepo, "findManyByIds", async (ids: string[]) => ids.flatMap((id) => (messages[id] ? [messages[id]] : []))],
      [ChatRepo, "listConsultationIdsByCase", async () => [{ id: "on-case" }]],
    ]);
  });
  afterEach(restoreAll);

  it("names the prompt behind a chat edit, and only for chats on the case", async () => {
    patch([[CaseManualEditRepo, "listBetween", async () => [row("e1", "reply-1"), row("e2", "reply-2"), row("e3", null)]]]);
    const [session] = await CaseManualEditSvc.sessionsOnDay("case-1", "ana", "2026-12-01", "Asia/Manila");
    const byId = Object.fromEntries(session!.edits.map((e) => [e.id, e]));
    expect(byId.e1!.sourcePrompt).to.include({ messageId: "ask-1", consultationId: "on-case" });
    // A private chat's edit still says it came from chat, but not what was asked.
    expect(byId.e2!).to.include({ sourceMessageId: "reply-2", sourcePrompt: null });
    expect(byId.e3!).to.include({ sourceMessageId: null, sourcePrompt: null });
  });
});
