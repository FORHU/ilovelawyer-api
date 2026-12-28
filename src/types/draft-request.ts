/** A "Draft a document" request (PH lawyer features plan, feature 11) riding on a chat turn:
 * chat-wonder's draft_request ({tool, document_type | pleading_type, fields}) plus the template's
 * key, which stays with the API to label the stored draft (MessageGeneratedDocument.templateKey). */
export interface DraftRequest {
  templateKey: string;
  tool: "generate_legal_document" | "draft_pleading";
  document_type?: string;
  pleading_type?: string;
  fields: Record<string, string>;
}
