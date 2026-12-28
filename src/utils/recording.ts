import { MEDIA_DOCUMENT_EXTENSIONS, MEDIA_DOCUMENT_MIME_TYPES } from "../constants";
import type { TenantCode } from "../types/tenant-code";

/** Audio/video evidence: its text is an AWS Transcribe transcript, not something anyone wrote. */
export function isRecording(doc: { name?: string | null; mimeType?: string | null }): boolean {
  if (doc.mimeType && MEDIA_DOCUMENT_MIME_TYPES.includes(doc.mimeType)) return true;
  const ext = doc.name?.split(".").pop()?.toLowerCase();
  return !!ext && MEDIA_DOCUMENT_EXTENSIONS.includes(ext);
}

/** The folder a recording goes in, whatever its speaker talks about. */
export const RECORDINGS_CATEGORY = "Recordings";

/** What each site's recordings are transcribed as. AWS Transcribe has no Philippine English. */
export const RECORDING_LANGUAGES: Record<TenantCode, string[]> = {
  KR: ["ko-KR", "en-US"],
  PH: ["en-US", "tl-PH"],
  UK: ["en-GB"],
};

/** A document's name as a prompt lists it, saying when its text was only heard by a machine. */
export function nameForPrompt(doc: { name: string; mimeType?: string | null }): string {
  return isRecording(doc) ? `${doc.name} (automatic transcript of a recording; names and numbers may be misheard)` : doc.name;
}

/** A word for someone's part in a case, with nothing that names them. */
const ROLE_WORDS = /^(?:(?:the|my|his|her|their|our|a|an|ang|si|yung|ko|ng|other|opposing|former|new|제|내|그)\s+|(?:landlord|landlady|tenant|lodger|owner|agent|employer|employee|manager|boss|supervisor|colleague|company|ceo|chairman|president|director|bank|client|witness|opponent|claimant|respondent|defendant|plaintiff|complainant|party|side|person|unknown|speaker|caller|neighbou?r|husband|wife|spouse|partner|father|mother|parent|son|daughter|brother|sister|child|friend|lawyer|solicitor|attorney|judge|police|doctor|seller|buyer|lender|borrower|may-ari|nangungupahan|amo|empleyado|saksi|kalaban|asawa|kapitbahay|abogado|kliyente|kapatid|anak|nanay|tatay|kaibigan|집주인|임대인|세입자|임차인|고용주|사업주|사장|대표|대표이사|이사|부장|과장|팀장|실장|원장|점장|직원|근로자|상사|동료|회사|은행|상대방|의뢰인|신청인|피신청인|원고|피고|증인|목격자|이웃|남편|아내|배우자|아버지|어머니|아들|딸|형|동생|친구|변호사|판사|경찰|의사|매도인|매수인)님?(?:\s+(?=\S)|$))+$/iu;

export function isRoleWord(text: string): boolean {
  return ROLE_WORDS.test(text.trim());
}

/** What a surname can start with in lowercase: "dela Cruz", "van der Berg". */
const SURNAME_PARTICLES = /^(?:(?:de|dela|delos|del|della|di|da|dos|du|la|las|los|le|van|von|der|den|ter|ten|bin|binti|ibn|al|el)[\s-]+)+(?=\p{Lu})/u;

/** Whether this can be someone's name, so that taking it out of a brief takes out nothing else:
 * not a number, a date, or a word like "landlord". */
export function isPersonName(text: string): boolean {
  const name = text.replace(SURNAME_PARTICLES, "");
  return name.length > 1 && /^\p{L}/u.test(name) && !/^\p{Ll}/u.test(name) && !/\p{N}/u.test(name) && !isRoleWord(name);
}
