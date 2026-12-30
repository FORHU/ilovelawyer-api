// src/services/chat-title.service.ts
// A consultation's title: the first title from the opening message, the re-title as the thread
// grows, and the fallbacks when the title model is unavailable. Moved out of chat.service.ts
// unchanged (Legal Terminal plan, change 16).
import ChatRepo from "../repositories/chat.repository";
import { generateTitleViaWs } from "../utils/chatWonder";
import { redis } from "../lib/redis";
import logger from "../utils/logger";
import { stripStructuredBlocks } from "../utils/response-parser";
import { getChatTitlePromptBuilder } from "../legal/prompt-registry";
import type { ChatTitleContext } from "../legal/shared/chat-title-context";
import { buildChatRetitlePrompt } from "../legal/shared/chat-retitle.prompt";
import type { TenantCode } from "../types/tenant-code";
import { emitToUser } from "../lib/socket";
import {
  KEEP_TITLE_SENTINEL,
  PROVISIONAL_GREETING_TITLE,
  PROVISIONAL_UNCLEAR_TITLE,
  SMALL_TALK_TITLE_SENTINEL,
  TITLE_CACHE_TTL,
  TITLE_MAX_CHARS,
  UNCLEAR_TITLE_SENTINEL,
} from "../constants";
import { titleCacheKey } from "../utils/chat.utils";

export default class ChatTitleSvc {
  /** tenantCode defaults to PH to preserve scripts/backfill-titles.ts's existing single-arg
   * call signature — callers that know the tenant's actual tenantCode (generateAndSaveTitle
   * below) must pass it explicitly. */
  static buildTitlePrompt(userMessage: string, tenantCode: TenantCode = "PH", context: ChatTitleContext = {}): string {
    return getChatTitlePromptBuilder(tenantCode)(userMessage, context);
  }

  static parseTitle(raw: string): string {
    const title = raw
      .split("\n")[0]
      // Double quotes never belong in a title; single quotes only as apostrophes inside a word
      // ("Driver's"). Quotes the model puts around a word ('Hi') are dropped as a pair instead of
      // one end being trimmed off and the other left dangling.
      .replace(/["\u201C\u201D]/g, "")
      // (\u2026except a plural possessive: "Parents' Custody" keeps its apostrophe.)
      .replace(/(^|[\s(])['\u2018\u2019]|['\u2018\u2019](?=[),:;.!?]|$)|(?<![sS])['\u2018\u2019](?=\s)/g, "$1")
      .replace(/\.$/, "")
      .trim();
    if (title.length <= TITLE_MAX_CHARS) return title;
    // Over-long model output is cut at the last whole word, never mid-word ("Document Analy").
    const cut = title.slice(0, TITLE_MAX_CHARS + 1);
    const space = cut.lastIndexOf(" ");
    return (space > 20 ? cut.slice(0, space) : cut.slice(0, TITLE_MAX_CHARS)).replace(/[\s,:;–—-]+$/, "");
  }

  /** The title prompts' "only a greeting / small talk" answer (see SMALL_TALK_TITLE_SENTINEL). */
  static isSmallTalkTitle(title: string): boolean {
    return title.trim().toUpperCase().replace(/[^A-Z_]/g, "") === SMALL_TALK_TITLE_SENTINEL;
  }

  /** True when a parsed title is the title prompts' explicit "couldn't confidently categorize
   * this" escape hatch (see UNCLEAR_TITLE_SENTINEL's doc comment) rather than a real title —
   * callers should treat this the same as no title at all, never save it verbatim. */
  static isUnclearTitle(title: string): boolean {
    return title.trim().toUpperCase() === UNCLEAR_TITLE_SENTINEL;
  }

  /** True only for a real "[Legal Area]: [Specific Issue]" title (the format both tenants' title
   * prompts require). Chat Wonder returns upstream failures as ordinary content — e.g.
   * "[Error] Error code: 429 - ..." when the model is rate-limited — which parseTitle would
   * otherwise happily save (and redis-cache) as the consultation's title, and which the
   * frontend then surfaces as a suggested prompt. A model reply that ignores the format
   * (echoing the user's non-legal message, small talk) is rejected the same way. */
  static isValidTitle(title: string): boolean {
    const t = title.trim();
    if (!t || /^\[?error\]?/i.test(t)) return false;
    return /^[^:]{2,}:\s*\S/.test(t);
  }

  /** "saved" — a title was written. "unclear" — the model deliberately declined (nothing coherent
   * to title). "failed" — no usable reply from the model (empty, error text, off-format), which
   * says nothing about the input — titleAfterReply retries those and, failing again, falls back
   * to a title built from the message/file names rather than leaving it untitled. */
  static async generateAndSaveTitle(
    consultationId: string,
    userMessage: string,
    tenantCode: TenantCode,
    userId: string,
    context: ChatTitleContext = {},
  ): Promise<TitleOutcome> {
    // Keyed on the attachment names too: the same vague "what is this?" over different files
    // must not reuse one cached title. Never cached with a reply excerpt (unique per turn).
    const cacheable = !context.replyExcerpt;
    const cacheKey = titleCacheKey(
      [userMessage, ...(context.attachmentNames ?? [])].join("\n"),
      tenantCode,
    );
    const startedAt = Date.now();

    let title = cacheable ? await redis.get<string>(cacheKey) : null;
    // Titles cached before isValidTitle existed may be error text — regenerate instead.
    if (title && !ChatTitleSvc.isValidTitle(title)) title = null;

    if (title) {
      logger.info("Chat title: cache hit", { consultationId, tenantCode });
    } else {
      const raw = await generateTitleViaWs(ChatTitleSvc.buildTitlePrompt(userMessage, tenantCode, context), { userId, consultationId });
      if (!raw) {
        logger.info("Chat title: model returned no content", {
          consultationId,
          tenantCode,
          elapsedMs: Date.now() - startedAt,
        });
        return "failed";
      }
      title = ChatTitleSvc.parseTitle(raw);
      // Left untitled rather than saved — gibberish/unclear input stays untitled (frontend
      // falls back to "Untitled consultation") instead of a fabricated legal category, and
      // since consultation.title stays null, the next message's send retries generation with
      // whatever the user says next.
      if (title && ChatTitleSvc.isUnclearTitle(title)) {
        logger.info("Chat title: model returned UNCLEAR_INPUT sentinel (working as intended)", {
          consultationId,
          tenantCode,
          raw: raw.slice(0, 120),
        });
        return "unclear";
      }
      if (title && ChatTitleSvc.isSmallTalkTitle(title)) {
        logger.info("Chat title: greeting/small talk, provisional title", { consultationId, tenantCode });
        return "smalltalk";
      }
      if (!title || !ChatTitleSvc.isValidTitle(title)) {
        logger.warn("Chat title: model reply wasn't a valid title (empty, error text or off-format)", {
          consultationId,
          tenantCode,
          raw: raw.slice(0, 120),
        });
        return "failed";
      }
      if (cacheable) redis.set(cacheKey, title, TITLE_CACHE_TTL);
    }

    const saved = await ChatTitleSvc.saveTitle(consultationId, userId, title, "AUTO");
    logger.info(saved ? "Chat title: saved" : "Chat title: user renamed it meanwhile, not overwritten", {
      consultationId,
      tenantCode,
      title,
      elapsedMs: Date.now() - startedAt,
    });
    return "saved";
  }

  /** A provisional title only fills an empty slot — an existing provisional title is left as it
   * is rather than flipping between "New Consultation" and "Unclear Request" each message. */
  static async saveProvisionalIfUntitled(consultationId: string, userId: string, title: string): Promise<void> {
    const current = await ChatRepo.findConsultationTitleState(consultationId);
    if (current?.title) return;
    await ChatTitleSvc.saveTitle(consultationId, userId, title, "PROVISIONAL");
  }

  /** Saves an AI/provisional title unless the user has set their own (see saveGeneratedTitle). */
  static async saveTitle(
    consultationId: string,
    userId: string,
    title: string,
    source: "AUTO" | "PROVISIONAL",
  ): Promise<boolean> {
    const saved = await ChatRepo.saveGeneratedTitle(consultationId, title, source);
    if (!saved) return false;
    // Pushed the moment it's saved (title generation usually finishes in 1-2s, well before the
    // reply itself) rather than waiting for the frontend's end-of-turn refetch, so the sidebar/
    // header title updates immediately instead of trailing behind the topic breakdown, which
    // only becomes available once the full reply is persisted.
    emitToUser(userId, "chat:title-updated", { consultationId, title });
    return true;
  }

  /**
   * Smart re-titling: on each substantive new message in an AI-titled consultation, asks the
   * model whether the title still fits the conversation (usually KEEP) or should become a
   * sharper/new one. Runs alongside the reply like the first title pass. Never throws, never
   * touches a user-set title (saveGeneratedTitle is conditional).
   */
  static async refreshTitle(p: {
    consultationId: string;
    tenantCode: TenantCode;
    userId: string;
    currentTitle: string;
    attachmentNames: string[];
  }): Promise<void> {
    try {
      // Includes the new message: it's saved before generation starts.
      const userMessages = await ChatRepo.listRecentUserMessageContents(p.consultationId, RETITLE_MESSAGE_WINDOW);
      if (userMessages.length === 0) return;
      const raw = await generateTitleViaWs(
        buildChatRetitlePrompt({
          jurisdiction: RETITLE_JURISDICTION_LABEL[p.tenantCode],
          currentTitle: p.currentTitle,
          userMessages,
          attachmentNames: p.attachmentNames,
        }),
        { userId: p.userId, consultationId: p.consultationId },
      );
      const title = raw ? ChatTitleSvc.parseTitle(raw) : "";
      if (!title || title.toUpperCase().includes(KEEP_TITLE_SENTINEL) || ChatTitleSvc.isUnclearTitle(title)) return;
      if (!ChatTitleSvc.isValidTitle(title) || title.toLowerCase() === p.currentTitle.trim().toLowerCase()) return;
      const saved = await ChatTitleSvc.saveTitle(p.consultationId, p.userId, title, "AUTO");
      if (saved) logger.info("Chat title: refreshed", { consultationId: p.consultationId, from: p.currentTitle, to: title });
    } catch (err) {
      logger.warn("Chat title: refresh failed (non-fatal, title unchanged)", { consultationId: p.consultationId, err });
    }
  }

  /**
   * Second title pass, once the reply is saved: a vague first message ("what are these
   * documents?", a bare file upload) is usually only titleable from what the answer says about
   * it. Runs only if pass 1 didn't save a title. If the model still gives nothing usable — an
   * outage, error text, off-format — falls back to a title built from the file names or the
   * message itself; only a deliberate "nothing coherent here" (gibberish) stays untitled.
   * Never throws: a title problem must not surface as a failed turn.
   */
  static async titleAfterReply(p: {
    consultationId: string;
    tenantCode: TenantCode;
    userId: string;
    userInput: string;
    typedInput: string;
    attachmentNames: string[];
    fullResponse: string;
    firstPass: Promise<TitleOutcome>;
  }): Promise<void> {
    try {
      const first = await p.firstPass;
      if (first === "saved") return;
      // A greeting has nothing more to title after the reply either (the reply is a greeting
      // back) — skip the second call and hold a neutral placeholder until a real question.
      if (first === "smalltalk") {
        await ChatTitleSvc.saveProvisionalIfUntitled(p.consultationId, p.userId, PROVISIONAL_GREETING_TITLE);
        return;
      }
      // Pass 1 may have lost a race with a rename, or saved via another instance. A provisional
      // title doesn't count — this pass exists to replace it.
      const current = await ChatRepo.findConsultationTitleState(p.consultationId);
      if (current?.title && current.titleSource !== "PROVISIONAL") return;

      const replyExcerpt = stripStructuredBlocks(p.fullResponse);
      const second = await ChatTitleSvc.generateAndSaveTitle(p.consultationId, p.userInput, p.tenantCode, p.userId, {
        attachmentNames: p.attachmentNames,
        replyExcerpt,
      }).catch(() => "failed" as const);
      if (second === "saved") return;
      if (second === "smalltalk") {
        await ChatTitleSvc.saveProvisionalIfUntitled(p.consultationId, p.userId, PROVISIONAL_GREETING_TITLE);
        return;
      }

      const fallback = second === "failed" ? fallbackTitle(p.typedInput, p.attachmentNames) : null;
      if (!fallback) {
        // Nothing coherent to title (gibberish): a provisional title beats "Untitled
        // consultation", and the next real message replaces it (needsTitle in the send path).
        await ChatTitleSvc.saveProvisionalIfUntitled(p.consultationId, p.userId, PROVISIONAL_UNCLEAR_TITLE);
        return;
      }
      await ChatTitleSvc.saveTitle(p.consultationId, p.userId, fallback, "AUTO");
      logger.info("Chat title: saved fallback title (model unavailable)", {
        consultationId: p.consultationId,
        title: fallback,
      });
    } catch (err) {
      logger.error("Chat title: post-reply pass failed (non-fatal)", { consultationId: p.consultationId, err });
    }
  }
}

export type TitleOutcome = "saved" | "unclear" | "smalltalk" | "failed";

/** How many recent user messages the re-title prompt sees — enough for the thread's direction. */
const RETITLE_MESSAGE_WINDOW = 6;

/** "You maintain the title of a ___ legal consultation": the re-title prompt's jurisdiction. */
const RETITLE_JURISDICTION_LABEL: Record<TenantCode, string> = { PH: "Philippine", UK: "UK", KR: "South Korean" };

/** A message worth re-checking the title for: two or more real words ("thanks" / "ok" / "asdf"
 * never change what a consultation is about, so they don't cost a model call). */
export function isSubstantive(text: string): boolean {
  return (text.match(/\p{L}{2,}/gu) ?? []).length >= 2;
}

/** Last resort when the title model is unavailable: "Document Review: <first file>" for an
 * upload, otherwise the start of the message itself. Null when there's nothing wordlike to use. */
function fallbackTitle(typedInput: string, attachmentNames: string[]): string | null {
  const clip = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean.length <= TITLE_MAX_CHARS) return clean;
    const cut = clean.slice(0, TITLE_MAX_CHARS - 1);
    return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : cut.length)}…`;
  };
  // With files attached the message is usually the vague part ("what are these?") — the file
  // name says more about the matter.
  const file = attachmentNames[0]?.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_-]+/g, " ").trim();
  if (file) return clip(`Document Review: ${file}`);
  const text = typedInput.trim().replace(/[?.!]+$/, "");
  // Two or more letter-words: a real phrase, not "asdf" or a lone emoji.
  if ((text.match(/\p{L}{2,}/gu) ?? []).length >= 2) {
    return clip(text.charAt(0).toUpperCase() + text.slice(1));
  }
  return null;
}

