import Joi from "joi";

export const listChunksByDocumentSchema = Joi.object({ caseDocumentId: Joi.string().required() });

// query, when present, BM25-ranks the document's chunks by relevance to it before returning
// them — see DocumentChunkSvc.listByDocument. Reordering only; nothing is dropped.
export const listChunksByDocumentQuerySchema = Joi.object({ query: Joi.string().allow("").optional() });

export const listChunksByFilterSchema = Joi.object({
  caseId: Joi.string(),
  consultationId: Joi.string(),
}).xor("caseId", "consultationId");

// GET /:caseDocumentId/video-segments/:segmentIndex/media?from=&to= (seconds in the full video).
export const videoSegmentMediaParamsSchema = Joi.object({ caseDocumentId: Joi.string().required(), segmentIndex: Joi.number().integer().min(0).required() });
export const videoSegmentMediaQuerySchema = Joi.object({ from: Joi.number().min(0).required(), to: Joi.number().min(Joi.ref("from")).required() });
