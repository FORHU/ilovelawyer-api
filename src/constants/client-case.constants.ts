/** How the client app names the other people in a case. Stored as Party.designation. */
export const CLIENT_PARTY_ROLES = ["Opposing party", "Witness", "Other"] as const;

export const CLIENT_CASE_TITLE_MAX_LENGTH = 150;
export const CLIENT_CASE_WHERE_MAX_LENGTH = 120;
export const CLIENT_MESSAGE_MAX_LENGTH = 4000;
/** A new client's story, told before any question is asked (POST /client/cases/story). Long enough
 * for ten minutes of speech; short enough to sit in one extraction prompt in full. */
export const CLIENT_STORY_MIN_LENGTH = 20;
export const CLIENT_STORY_MAX_LENGTH = 8000;
/** "Something's not right" after reading what we understood: a fix, not a second story. */
export const CLIENT_STORY_CORRECTION_MAX_LENGTH = 1500;
/** Case documents one chat message can carry. */
export const CLIENT_MESSAGE_DOCUMENTS_MAX = 5;
/** A voice message's recording — generously above a few minutes of webm/opus, well under what
 * Amazon Transcribe's batch API accepts. */
export const VOICE_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;
/** How long the link the Documents tab opens a file with stays valid. The app fetches a fresh one
 * on every View; an hour, like the lawyer side's document links, so a recording or an open tab
 * keeps working. Access is re-checked on every open (FilesSvc.resolve), whatever this is. */
export const CLIENT_DOCUMENT_LINK_SECONDS = 3600;
/** "What happened" and "what I want", kept together in Case.notes. */
export const CLIENT_CASE_NOTES_MAX_LENGTH = 2000;
/** Room for a KR intake story and the client's existing manual notes. */
export const KR_CLIENT_CASE_NOTES_MAX_LENGTH = 12000;
