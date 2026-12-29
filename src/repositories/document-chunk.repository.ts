import crypto from "crypto";
import prisma from "../lib/prisma";
import { Prisma } from "@prisma/client";
import { openField, sealField } from "../utils/field-crypto";

type DbClient = Prisma.TransactionClient | typeof prisma;

/** Which set of chunk vectors a query uses: OpenAI's text-embedding-3-small (`embedding`, the main
 * one) or Cohere Embed v4 on Bedrock (`embeddingBedrock`, searched while OpenAI is unavailable).
 * The two are never compared with each other. */
export type VectorSet = "openai" | "bedrock";
export const vectorColumnName = (set: VectorSet) => (set === "bedrock" ? '"embeddingBedrock"' : "embedding");
const vectorColumn = (set: VectorSet) => Prisma.raw(vectorColumnName(set));
const chunkVectorColumn = (set: VectorSet) => Prisma.raw(`c.${vectorColumnName(set)}`);

export interface NewChunk {
  caseDocumentId: string;
  chunkIndex: number;
  chunkText: string;
  charCount: number;
  /** null when embeddings were unavailable at indexing time; the backfill fills it in later. */
  embedding: number[] | null;
  pageNumber?: number | null;
}

export interface DocumentChunkRow {
  id: string;
  caseDocumentId: string;
  chunkIndex: number;
  chunkText: string;
  charCount: number;
  createdAt: Date;
}

/** The text of every chunk is stored sealed (utils/field-crypto.ts) while field encryption is on, and
 * opened here, so nothing outside this repository (BM25, chat, Chat Wonder's document fetch) ever
 * sees a sealed value. A chunk that cannot be opened (its key is gone) reads as empty text. */
export const CHUNK_TEXT = "CaseDocumentChunk.chunkText";
const openText = (stored: string): string => openField(stored, CHUNK_TEXT) ?? "";

// Rows per INSERT statement. A document can produce tens of thousands of chunks (e.g. a 50MB
// PDF) — one round-trip per row blows past Prisma's interactive-transaction timeout, so rows are
// batched into multi-row VALUES statements instead.
const INSERT_BATCH_SIZE = 500;
const COLUMNS_PER_ROW = 7;

// Rows per SELECT page when reading chunks back out — see findByDocument for why this needs to
// be paged rather than a single query.
const SELECT_BATCH_SIZE = 200;

/** Most text findFullTextsByDocuments returns per document unless a caller asks for less — about
 * 2,000+ pages, past any real filing, so quote checks (case reconstruction, decision records,
 * grounding) still see whole documents; only a pathological upload is cut, where a quote beyond
 * this point goes unverified instead of the API running out of memory. */
export const FULL_TEXT_MAX_CHARS_PER_DOCUMENT = 5_000_000;
// Chunks per page while reading full text (each chunk is at most ~8,000 characters).
const FULL_TEXT_PAGE_SIZE = 200;

/** Cosine similarity floor (`1 - <=>`). Matches ADR 0010's minSimilarity 0.3 so weak
 * neighbors do not consume the 12k inlined-context budget. */
const MIN_CHUNK_SIMILARITY = 0.3;
/** After the per-document floor, keep only the strongest hits for chat-wonder inlining. */
const GLOBAL_RELEVANT_CHUNK_LIMIT = 24;

export default class DocumentChunkRepo {
  static async deleteByDocument(caseDocumentId: string, client: DbClient = prisma): Promise<void> {
    await client.$executeRaw`DELETE FROM "CaseDocumentChunk" WHERE "caseDocumentId" = ${caseDocumentId}`;
  }

  static async insertMany(chunks: NewChunk[], client: DbClient = prisma): Promise<void> {
    for (let i = 0; i < chunks.length; i += INSERT_BATCH_SIZE) {
      const batch = chunks.slice(i, i + INSERT_BATCH_SIZE);
      const placeholders: string[] = [];
      const params: unknown[] = [];

      batch.forEach((chunk, row) => {
        const base = row * COLUMNS_PER_ROW;
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::vector, $${base + 7}, now())`,
        );
        params.push(
          crypto.randomUUID(),
          chunk.caseDocumentId,
          chunk.chunkIndex,
          sealField(chunk.chunkText, CHUNK_TEXT, true),
          chunk.charCount,
          chunk.embedding ? `[${chunk.embedding.join(",")}]` : null,
          chunk.pageNumber ?? null,
        );
      });

      await client.$executeRawUnsafe(
        `INSERT INTO "CaseDocumentChunk" (id, "caseDocumentId", "chunkIndex", "chunkText", "charCount", embedding, "pageNumber", "createdAt")
         VALUES ${placeholders.join(", ")}`,
        ...params,
      );
    }
  }

  /** Ordered chunk ids for a document — for callers (e.g. the Chat Wonder request payload)
   * that only need to reference chunks, not their content. Only the chunks covering the first
   * `maxChars` characters (default FULL_TEXT_MAX_CHARS_PER_DOCUMENT): callers load these ids'
   * text next, and a huge upload's every chunk (17k+ for a 100MB TXT) in several case-analysis
   * jobs at once ran the API out of heap. */
  static async findIdsByDocument(
    caseDocumentId: string,
    options: { maxChars?: number } = {},
    client: DbClient = prisma,
  ): Promise<string[]> {
    const maxChars = options.maxChars ?? FULL_TEXT_MAX_CHARS_PER_DOCUMENT;
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT id
      FROM (
        SELECT id, "chunkIndex",
               SUM("charCount") OVER (ORDER BY "chunkIndex") - "charCount" AS chars_before
        FROM "CaseDocumentChunk"
        WHERE "caseDocumentId" = ${caseDocumentId}
      ) ranked
      WHERE chars_before < ${maxChars}
      ORDER BY "chunkIndex" ASC
    `;
    return rows.map((row) => row.id);
  }

  /** Chunk text for a set of ids (preserves input order). Used to inline grounding into
   * chat-wonder's document_context when the callback fetch to this API may fail. */
  static async findTextsByIds(
    ids: string[],
    client: DbClient = prisma,
  ): Promise<{ id: string; caseDocumentId: string; chunkText: string; chunkIndex: number; pageNumber: number | null }[]> {
    if (ids.length === 0) return [];
    const rows = await client.$queryRaw<{ id: string; caseDocumentId: string; chunkText: string; chunkIndex: number; pageNumber: number | null }[]>`
      SELECT id, "caseDocumentId", "chunkText", "chunkIndex", "pageNumber"
      FROM "CaseDocumentChunk"
      WHERE id IN (${Prisma.join(ids)})
    `;
    const byId = new Map(rows.map((r) => [r.id, { ...r, chunkText: openText(r.chunkText) }]));
    return ids.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
  }

  /** Chunk text on one page of a document, in reading order — the passage a mind map node cites
   * as `{ documentId, page }` (mind-map-jev.ts). Empty when the document has no chunks on that
   * page (or wasn't extracted page-by-page). */
  static async findTextsByPage(
    caseDocumentId: string,
    pageNumber: number,
    client: DbClient = prisma,
  ): Promise<string[]> {
    const rows = await client.$queryRaw<{ chunkText: string }[]>`
      SELECT "chunkText"
      FROM "CaseDocumentChunk"
      WHERE "caseDocumentId" = ${caseDocumentId} AND "pageNumber" = ${pageNumber}
      ORDER BY "chunkIndex" ASC
    `;
    return rows.map((row) => openText(row.chunkText));
  }

  /** Chunk ids ranked by embedding similarity (pgvector cosine distance, `<=>`) against a
   * query embedding, scoped to one document. This is what actually uses the `embedding`
   * column stored per chunk — `findIdsByDocument` above returns every chunk unfiltered and
   * never touches it. Callers embed the user's question (see `embedding.ts::embedText`) and
   * pass the resulting vector in here to get back only the most relevant chunks. */
  static async findRelevantByDocument(
    caseDocumentId: string,
    queryEmbedding: number[],
    limit = 10,
    client: DbClient = prisma,
    set: VectorSet = "openai",
  ): Promise<string[]> {
    const vectorLiteral = `[${queryEmbedding.join(",")}]`;
    const column = vectorColumn(set);
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT id
      FROM "CaseDocumentChunk"
      WHERE "caseDocumentId" = ${caseDocumentId}
        AND ${column} IS NOT NULL
      ORDER BY ${column} <=> ${vectorLiteral}::vector
      LIMIT ${limit}
    `;
    return rows.map((row) => row.id);
  }

  /** Same ranking + per-document floor as `findRelevantByCase`, but scoped to READY documents
   * attached to a consultation. Results are similarity-desc, weak hits dropped, then globally
   * capped — see `findRelevantByCase`. */
  static async findRelevantByConsultation(
    consultationId: string,
    queryEmbedding: number[],
    perDocumentFloor = 3,
    client: DbClient = prisma,
    startRank = 1,
    set: VectorSet = "openai",
  ): Promise<{ id: string; caseDocumentId: string; similarity: number }[]> {
    const vectorLiteral = `[${queryEmbedding.join(",")}]`;
    const endRank = startRank + perDocumentFloor - 1;
    const column = chunkVectorColumn(set);
    return client.$queryRaw<{ id: string; caseDocumentId: string; similarity: number }[]>`
      WITH ranked AS (
        SELECT c.id, c."caseDocumentId",
               1 - (${column} <=> ${vectorLiteral}::vector) AS similarity,
               ROW_NUMBER() OVER (
                 PARTITION BY c."caseDocumentId"
                 ORDER BY ${column} <=> ${vectorLiteral}::vector
               ) AS doc_rank
        FROM "CaseDocumentChunk" c
        INNER JOIN "Document" d ON d.id = c."caseDocumentId"
        WHERE d."consultationId" = ${consultationId}
          AND d."ragStatus" = 'READY'
          AND ${column} IS NOT NULL
      )
      SELECT id, "caseDocumentId", similarity
      FROM ranked
      WHERE doc_rank BETWEEN ${startRank} AND ${endRank}
        AND similarity >= ${MIN_CHUNK_SIMILARITY}
      ORDER BY similarity DESC
      LIMIT ${GLOBAL_RELEVANT_CHUNK_LIMIT}
    `;
  }

  /** Same ranking as `findRelevantByDocument`, but across every READY document under a case —
   * with a per-document floor so a case with many documents doesn't let a few large/textually-
   * similar documents crowd out every chunk slot from smaller or less-similar-worded ones. Each
   * READY document contributes up to `perDocumentFloor` of its own best-ranked chunks (or all of
   * them, if it has fewer); that set is then filtered to cosine similarity >= 0.3 and globally
   * capped so `formatGroundingContext`'s 12k char budget is spent on the strongest hits first.
   * Returns chunk id + owning document id (plus similarity) so callers can build chat-wonder's
   * `case_document_ids` + `case_document_chunk_ids` payload in rank order.
   *
   * `startRank` pages further down each document's own ranking (1-based, inclusive) — the
   * initial call uses the default (rank 1..perDocumentFloor); a follow-up "load more relevant
   * chunks" call passes `startRank = perDocumentFloor + 1` (etc.) to fetch the next slice
   * per document instead of re-returning the same top chunks. */
  /**
   * For each of `chunkIds`, its `perChunk` most similar other chunks among the same set with
   * cosine similarity >= `minSimilarity` — pairs of passages likely about the same thing. Computed
   * in Postgres (never pulls embeddings into JS); the set is the few hundred chunks that contain
   * a fact, so the self-join stays small. Each unordered pair may appear from both sides.
   */
  static async findSimilarChunkPairs(
    chunkIds: string[],
    minSimilarity: number,
    perChunk: number,
    client: DbClient = prisma,
  ): Promise<{ a: string; b: string; similarity: number }[]> {
    if (chunkIds.length < 2) return [];
    return client.$queryRaw<{ a: string; b: string; similarity: number }[]>`
      WITH pairs AS (
        SELECT x.id AS a, y.id AS b, 1 - (x.embedding <=> y.embedding) AS similarity
        FROM "CaseDocumentChunk" x
        JOIN "CaseDocumentChunk" y ON x.id <> y.id
        WHERE x.id = ANY(${chunkIds}) AND y.id = ANY(${chunkIds})
          AND x.embedding IS NOT NULL AND y.embedding IS NOT NULL
      ), ranked AS (
        SELECT a, b, similarity, ROW_NUMBER() OVER (PARTITION BY a ORDER BY similarity DESC) AS rn
        FROM pairs
        WHERE similarity >= ${minSimilarity}
      )
      SELECT a, b, similarity::float8 AS similarity FROM ranked WHERE rn <= ${perChunk}
    `;
  }

  static async findRelevantByCase(
    caseId: string,
    queryEmbedding: number[],
    perDocumentFloor = 3,
    client: DbClient = prisma,
    startRank = 1,
    set: VectorSet = "openai",
  ): Promise<{ id: string; caseDocumentId: string; similarity: number }[]> {
    const vectorLiteral = `[${queryEmbedding.join(",")}]`;
    const endRank = startRank + perDocumentFloor - 1;
    const column = chunkVectorColumn(set);
    // Joined to Case and, #373, required to share its organization — same null-org exception as
    // DocumentRepo.listAllByCase/relevantChunksForScope (a case with no organization has nothing to
    // match against, so every document reached by caseId stands) — so a chunk from a document
    // planted in, or left behind in, another org's case is never ranked into this case's grounding.
    return client.$queryRaw<{ id: string; caseDocumentId: string; similarity: number }[]>`
      WITH ranked AS (
        SELECT c.id, c."caseDocumentId",
               1 - (${column} <=> ${vectorLiteral}::vector) AS similarity,
               ROW_NUMBER() OVER (
                 PARTITION BY c."caseDocumentId"
                 ORDER BY ${column} <=> ${vectorLiteral}::vector
               ) AS doc_rank
        FROM "CaseDocumentChunk" c
        INNER JOIN "Document" d ON d.id = c."caseDocumentId"
        INNER JOIN "Case" cs ON cs.id = d."caseId"
        WHERE d."caseId" = ${caseId}
          AND d."ragStatus" = 'READY'
          AND ${column} IS NOT NULL
          AND (cs."organizationId" IS NULL OR d."organizationId" = cs."organizationId")
      )
      SELECT id, "caseDocumentId", similarity
      FROM ranked
      WHERE doc_rank BETWEEN ${startRank} AND ${endRank}
        AND similarity >= ${MIN_CHUNK_SIMILARITY}
      ORDER BY similarity DESC
      LIMIT ${GLOBAL_RELEVANT_CHUNK_LIMIT}
    `;
  }

  /**
   * Ordered chunk listing for a document (text only, no embedding — the only consumer of this,
   * chat-wonder-v2-api's get_case_document, reads just `id`/`chunkText`; ranking against a query
   * is done server-side in Postgres via findRelevantBy*, which never materializes embeddings
   * into JS). Fetched in pages of SELECT_BATCH_SIZE rather than one `$queryRaw` call: a large
   * document's full chunk set (tens of thousands of rows, up to EMBEDDING_CHAR_CAP chars each)
   * can still push a single call's total result size past Prisma's napi string-conversion limit
   * ("Failed to convert rust `String` into napi `string`", prisma/prisma#13864). Paging keeps
   * each call's payload bounded; the final in-memory array is still the full chunk set.
   */
  /**
   * Full text of several documents at once, joined from their chunks in chunkIndex order —
   * no embeddings pulled (unlike findByDocument), so it stays cheap for a whole case. Used to
   * inline a small bundle into a chat turn whole (see chatWonder.ts fullTextsFor): the
   * Brackenmoor benchmark showed the model treating a relevance-filtered fetch as the entire
   * exhibit, so for bundles that fit the budget we hand it every document in full up front.
   */
  /** Each document's chunk text in order, joined with "\n" — at most `maxCharsPerDocument`
   * characters of it (default FULL_TEXT_MAX_CHARS_PER_DOCUMENT). Chunks are read a page at a time
   * and reading stops once a document has enough, so a huge upload (a 45MB spreadsheet is ~112M
   * characters) never lands in memory whole; several case-analysis jobs call this at once, and
   * loading everything ran the API out of heap. Callers that only use a fixed budget per document
   * pass it here. A document with no chunks is absent from the map, as before. */
  static async findFullTextsByDocuments(
    caseDocumentIds: string[],
    options: { maxCharsPerDocument?: number; maxTotalChars?: number } = {},
    client: DbClient = prisma,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const maxChars = options.maxCharsPerDocument ?? FULL_TEXT_MAX_CHARS_PER_DOCUMENT;
    // `maxTotalChars`: stop reading once the documents read so far pass it. A caller that only
    // wants the case when it fits a budget (chatWonder.ts fullTextsFor) needs no more than that to
    // know it does not fit; it used to read up to maxChars of every document and then drop it all.
    let total = 0;
    for (const caseDocumentId of new Set(caseDocumentIds)) {
      if (options.maxTotalChars !== undefined && total > options.maxTotalChars) break;
      const parts: string[] = [];
      let chars = 0;
      let afterIndex = -1;
      while (chars < maxChars) {
        const rows = await client.caseDocumentChunk.findMany({
          where: { caseDocumentId, chunkIndex: { gt: afterIndex } },
          select: { chunkIndex: true, chunkText: true },
          orderBy: { chunkIndex: "asc" },
          take: FULL_TEXT_PAGE_SIZE,
        });
        for (const r of rows) {
          const text = openText(r.chunkText);
          parts.push(text);
          chars += text.length + 1;
          if (chars >= maxChars) break;
        }
        if (rows.length < FULL_TEXT_PAGE_SIZE) break;
        afterIndex = rows[rows.length - 1].chunkIndex;
      }
      if (parts.length) {
        const text = parts.join("\n").slice(0, maxChars);
        out.set(caseDocumentId, text);
        total += text.length;
      }
    }
    return out;
  }

  /** A document's chunk texts in order with their page numbers, up to `maxChars` characters, read
   * a page at a time as findFullTextsByDocuments does. For finding the page a quote sits on. */
  static async findPagedTextsByDocument(
    caseDocumentId: string,
    maxChars: number,
    client: DbClient = prisma,
  ): Promise<{ pageNumber: number | null; text: string }[]> {
    const out: { pageNumber: number | null; text: string }[] = [];
    let chars = 0;
    let afterIndex = -1;
    while (chars < maxChars) {
      const rows = await client.caseDocumentChunk.findMany({
        where: { caseDocumentId, chunkIndex: { gt: afterIndex } },
        select: { chunkIndex: true, chunkText: true, pageNumber: true },
        orderBy: { chunkIndex: "asc" },
        take: FULL_TEXT_PAGE_SIZE,
      });
      for (const r of rows) {
        const text = openText(r.chunkText);
        out.push({ pageNumber: r.pageNumber, text });
        chars += text.length + 1;
        if (chars >= maxChars) break;
      }
      if (rows.length < FULL_TEXT_PAGE_SIZE) break;
      afterIndex = rows[rows.length - 1].chunkIndex;
    }
    return out;
  }

  /** The mean of a document's chunk embeddings (pgvector's AVG), for ilovelawyer-graphify: one vector per
   * document, so embeddings never leave this database. Null when no chunk has an embedding. */
  static async averageEmbedding(caseDocumentId: string, client: DbClient = prisma): Promise<number[] | null> {
    const rows = await client.$queryRaw<{ centroid: string | null }[]>`
      SELECT AVG("embedding")::text AS "centroid"
      FROM "CaseDocumentChunk"
      WHERE "caseDocumentId" = ${caseDocumentId} AND "embedding" IS NOT NULL
    `;
    const text = rows[0]?.centroid;
    if (!text) return null;
    const values = text.replace(/^\[|\]$/g, "").split(",").map(Number);
    return values.length && values.every(Number.isFinite) ? values : null;
  }

  /** One page of a document's opened chunk texts after chunk `afterIndex`, for ilovelawyer-graphify.
   * `nextAfter` is the index to pass for the next page, null after the last one. */
  static async findTextPage(
    caseDocumentId: string,
    afterIndex: number,
    limit: number,
    client: DbClient = prisma,
  ): Promise<{ chunks: { index: number; page: number | null; text: string }[]; nextAfter: number | null }> {
    const rows = await client.caseDocumentChunk.findMany({
      where: { caseDocumentId, chunkIndex: { gt: afterIndex } },
      select: { chunkIndex: true, chunkText: true, pageNumber: true },
      orderBy: { chunkIndex: "asc" },
      take: limit,
    });
    return {
      chunks: rows.map((r) => ({ index: r.chunkIndex, page: r.pageNumber, text: openText(r.chunkText) })),
      nextAfter: rows.length === limit ? rows[rows.length - 1].chunkIndex : null,
    };
  }

  /** A document's chunks in order, paged — up to the chunk that reaches `maxChars` characters
   * (default FULL_TEXT_MAX_CHARS_PER_DOCUMENT), for the same reason as findIdsByDocument. */
  static async findByDocument(
    caseDocumentId: string,
    options: { maxChars?: number } = {},
    client: DbClient = prisma,
  ): Promise<DocumentChunkRow[]> {
    const maxChars = options.maxChars ?? FULL_TEXT_MAX_CHARS_PER_DOCUMENT;
    const rows: DocumentChunkRow[] = [];
    let offset = 0;
    let chars = 0;

    while (chars < maxChars) {
      const batch = await client.$queryRaw<DocumentChunkRow[]>`
        SELECT id, "caseDocumentId", "chunkIndex", "chunkText", "charCount", "createdAt"
        FROM "CaseDocumentChunk"
        WHERE "caseDocumentId" = ${caseDocumentId}
        ORDER BY "chunkIndex" ASC
        LIMIT ${SELECT_BATCH_SIZE} OFFSET ${offset}
      `;
      for (const row of batch) {
        rows.push({ ...row, chunkText: openText(row.chunkText) });
        chars += row.charCount;
        if (chars >= maxChars) break;
      }
      if (batch.length < SELECT_BATCH_SIZE) break;
      offset += SELECT_BATCH_SIZE;
    }

    return rows;
  }

  /** READY documents with at least one chunk saved without a vector (embeddings were unavailable
   * when it was indexed; see DocumentExtractionSvc), for the embedding backfill. Uses the partial
   * index CaseDocumentChunk_missing_embedding_idx. */
  static async findDocumentIdsMissingEmbeddings(limit: number, client: DbClient = prisma, set: VectorSet = "openai"): Promise<string[]> {
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT c."caseDocumentId" AS id
      FROM "CaseDocumentChunk" c
      INNER JOIN "Document" d ON d.id = c."caseDocumentId"
      WHERE ${chunkVectorColumn(set)} IS NULL AND d."ragStatus" = 'READY'
      LIMIT ${limit}
    `;
    return rows.map((row) => row.id);
  }

  /** Which of `caseDocumentIds` still have chunks without a vector. Search ranks those documents
   * by keywords alongside the embedding results, so a document indexed during an OpenAI outage
   * isn't left out of chat until the backfill reaches it. */
  static async findIdsWithMissingEmbeddings(caseDocumentIds: string[], client: DbClient = prisma, set: VectorSet = "openai"): Promise<Set<string>> {
    if (!caseDocumentIds.length) return new Set();
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT "caseDocumentId" AS id
      FROM "CaseDocumentChunk"
      WHERE "caseDocumentId" = ANY(${caseDocumentIds}::text[]) AND ${vectorColumn(set)} IS NULL
    `;
    return new Set(rows.map((row) => row.id));
  }

  /** A document's chunks that have no vector yet, in order, with their text opened. */
  static async findChunksMissingEmbeddings(
    caseDocumentId: string,
    limit: number,
    client: DbClient = prisma,
    set: VectorSet = "openai",
  ): Promise<{ id: string; chunkText: string }[]> {
    const rows = await client.$queryRaw<{ id: string; chunkText: string }[]>`
      SELECT id, "chunkText"
      FROM "CaseDocumentChunk"
      WHERE "caseDocumentId" = ${caseDocumentId} AND ${vectorColumn(set)} IS NULL
      ORDER BY "chunkIndex" ASC
      LIMIT ${limit}
    `;
    return rows.map((row) => ({ id: row.id, chunkText: openText(row.chunkText) }));
  }

  /** Writes vectors onto chunks that have none. A chunk already filled, or replaced by a re-index
   * (new id), is left alone. Returns how many rows were filled. */
  static async setEmbeddings(rows: { id: string; embedding: number[] }[], client: DbClient = prisma, set: VectorSet = "openai"): Promise<number> {
    if (!rows.length) return 0;
    const placeholders = rows.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`);
    const params = rows.flatMap((row) => [row.id, `[${row.embedding.join(",")}]`]);
    const column = vectorColumnName(set);
    return client.$executeRawUnsafe(
      `UPDATE "CaseDocumentChunk" AS c SET ${column} = v.embedding::vector
       FROM (VALUES ${placeholders.join(", ")}) AS v(id, embedding)
       WHERE c.id = v.id AND c.${column} IS NULL`,
      ...params,
    );
  }

  /** A document's chunk text from `fromIndex` on, joined with "\n", up to `maxChars`: the transcript
   * under a video's analysis chunks (VideoAnalysisJob.prefixChunkCount). */
  static async findTextFrom(caseDocumentId: string, fromIndex: number, maxChars: number, client: DbClient = prisma): Promise<string> {
    const parts: string[] = [];
    let chars = 0;
    let afterIndex = fromIndex - 1;
    while (chars < maxChars) {
      const rows = await client.caseDocumentChunk.findMany({
        where: { caseDocumentId, chunkIndex: { gt: afterIndex } },
        select: { chunkIndex: true, chunkText: true },
        orderBy: { chunkIndex: "asc" },
        take: FULL_TEXT_PAGE_SIZE,
      });
      for (const r of rows) {
        const text = openText(r.chunkText);
        parts.push(text);
        chars += text.length + 1;
        if (chars >= maxChars) break;
      }
      if (rows.length < FULL_TEXT_PAGE_SIZE) break;
      afterIndex = rows[rows.length - 1].chunkIndex;
    }
    return parts.join("\n").slice(0, maxChars);
  }

  /** Replaces the `removeCount` chunks starting at `at` with `rows` (whose chunkIndex values are
   * ignored and renumbered from `at`), moving every later chunk along so the order stays whole.
   * For a video's analysis and segment timelines, kept in front of its transcript. Pass a
   * transaction client: the three steps must land together. */
  static async spliceChunks(caseDocumentId: string, at: number, removeCount: number, rows: NewChunk[], client: DbClient = prisma): Promise<void> {
    if (removeCount > 0) {
      await client.$executeRaw`DELETE FROM "CaseDocumentChunk" WHERE "caseDocumentId" = ${caseDocumentId} AND "chunkIndex" >= ${at} AND "chunkIndex" < ${at + removeCount}`;
    }
    const shift = rows.length - removeCount;
    if (shift !== 0) {
      await client.$executeRaw`UPDATE "CaseDocumentChunk" SET "chunkIndex" = "chunkIndex" + ${shift} WHERE "caseDocumentId" = ${caseDocumentId} AND "chunkIndex" >= ${at + removeCount}`;
    }
    if (rows.length) await DocumentChunkRepo.insertMany(rows.map((row, i) => ({ ...row, caseDocumentId, chunkIndex: at + i })), client);
  }

  /**
   * Post-processing verification (task step 4): confirms chunk count and that every
   * persisted row actually has a non-null embedding vector, not just a row count match.
   */
  static async verify(caseDocumentId: string, client: DbClient = prisma): Promise<{ chunkCount: number; embeddedCount: number }> {
    const rows = await client.$queryRaw<{ chunk_count: bigint; embedded_count: bigint }[]>`
      SELECT count(*) AS chunk_count, count(embedding) AS embedded_count
      FROM "CaseDocumentChunk"
      WHERE "caseDocumentId" = ${caseDocumentId}
    `;
    const row = rows[0];
    return { chunkCount: Number(row?.chunk_count ?? 0), embeddedCount: Number(row?.embedded_count ?? 0) };
  }
}
