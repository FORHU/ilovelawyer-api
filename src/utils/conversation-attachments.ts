import { languageOf } from "./client-questions-plan";
import type { TenantCode } from "../types/tenant-code";

type Attachment = { id: string; name: string; caseId: string | null };

// Search filenames as words so "west-shutter-handover.txt" can be referred to as
// "the handover record". A tied reference never authorizes reading either passage.
const generic = new Set(["a", "an", "the", "my", "our", "file", "document", "record", "attachment", "copy",
  "파일", "문서", "자료", "첨부", "ang", "ng", "mga", "aking", "dokumento"]);
const words = (s: string) => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const fileReference = /\b(?:record|document|attachment|uploaded|attached|receipt|report|letter|notice|invoice|screenshot|scan|pdf)\b|\b(?:the|this|that|my|which)\s+file\b|(?:첨부|파일|문서|자료|영수증|기록|보고서|통지서)|\b(?:dokumento|liham|resibo|ulat|larawan|in-upload|kalakip)\b/iu;
const readingReference = /\b(?:read|reread|quote|extract|summari[sz]e|wording|passage|paragraph|page)\b|\b(?:what|where)\b[^.!?]{0,80}\b(?:say|says|said|state|states|written)\b|(?:본문|원문|문구|내용|읽어|적혀)|\b(?:basahin|nakasulat|nakasaad|nilalaman|sipiin)\b/iu;
const creation = /\b(?:draft|write|create|prepare)\s+(?:me\s+)?(?:an?\s+|new\s+)(?:letter|notice|report|invoice|file|record)\b|(?:새|새로운)\s*(?:문서|파일|보고서)/iu;

export function previousAccountAttachments<T extends Attachment>(documents: T[], supplied: Set<string>, text: string): T[] {
  const candidates = documents.filter(d => d.caseId !== null || supplied.has(d.id));
  const query = text.normalize("NFKC").toLowerCase();
  const queryWords = new Set(words(query));
  const refersToFile = readingReference.test(query) || fileReference.test(query) && !creation.test(query);
  const scored = candidates.map(doc => {
    const name = doc.name.normalize("NFKC").toLowerCase();
    const nameWords = words(name.replace(/\.[^.]+$/u, "")).filter(w => w.length >= 2 && !generic.has(w));
    const exact = name && query.includes(name);
    const matches = nameWords.filter(w => queryWords.has(w) || /[가-힣]/u.test(w) && query.includes(w));
    const score = exact ? Infinity : refersToFile ? new Set(matches).size : 0;
    return { doc, score };
  });
  const highest = scored.reduce((best, item) => Math.max(best, item.score), 0);
  const matches = highest ? scored.filter(i => i.score === highest).map(i => i.doc) :
    refersToFile ? candidates : [];
  return matches.some(d => !d.caseId) ? matches : [];
}

/** A status or clarification can be answered from owned upload metadata alone. */
export function attachmentStatusReply(documents: { name: string; ragStatus: string }[], text: string, site: TenantCode | null,
  requestedLanguage?: string): { reply: string; suggestions: string[]; draft: null } | null {
  if (!documents.length) return null;
  const requested = requestedLanguage === "fil" ? "tl" : requestedLanguage;
  const language = requested === "en" || requested === "ko" || requested === "tl" ? requested : languageOf(text, site);
  const names = documents.slice(0, 4).map(d => "“" + d.name + "”").join(", ");
  let reply: string;
  if (documents.length > 1) {
    reply = { en: "Which file would you like me to read? " + names, ko: "어느 파일을 확인할까요? " + names,
      tl: "Aling file ang gusto mong basahin ko? " + names }[language];
  } else if (documents[0].ragStatus === "PENDING") {
    reply = { en: names + " is still processing. I can show you the wording once the text is readable.",
      ko: names + " 파일을 아직 처리 중이에요. 본문을 읽을 수 있게 되면 문구를 확인할 수 있어요.",
      tl: "Pinoproseso pa ang " + names + ". Maipapakita ko ang eksaktong nakasulat kapag mababasa na ang teksto." }[language];
  } else if (documents[0].ragStatus === "FAILED") {
    reply = { en: "I received " + names + ", but its text could not be extracted. I can check any passage you paste here.",
      ko: names + " 파일은 받았지만 본문을 추출하지 못했어요. 확인할 문구를 붙여 넣으면 함께 볼 수 있어요.",
      tl: "Natanggap ko ang " + names + ", pero hindi mabasa ang teksto. Maaari mong idikit dito ang bahaging gusto mong suriin." }[language];
  } else return null;
  return { reply, suggestions: [], draft: null };
}
