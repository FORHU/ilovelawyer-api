/** Inside one case refresh, steps that ask for the same documents share one excerpt pack instead of
 * each loading and decrypting every chunk again. Outside a refresh nothing is shared. */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import { buildFactExcerptPack, type ChunkRow } from "../src/utils/case-document-excerpts";
import { caseRefreshInputs } from "../src/services/case-refresh-write";

describe("buildFactExcerptPack: one pack per refresh run", () => {
  const original = { ids: DocumentChunkRepo.findIdsByDocument, texts: DocumentChunkRepo.findTextsByIds };
  let reads = 0;
  afterEach(() => {
    DocumentChunkRepo.findIdsByDocument = original.ids;
    DocumentChunkRepo.findTextsByIds = original.texts;
  });

  const docs = [{ id: "a", name: "A.pdf" }, { id: "b", name: "B.pdf" }];
  const stub = () => {
    reads = 0;
    const rows = (doc: string): ChunkRow[] =>
      [0, 1].map((chunkIndex) => ({ id: `${doc}-${chunkIndex}`, caseDocumentId: doc, chunkText: `On 3 May 2026 ${doc} paid £${chunkIndex + 1},000.`, chunkIndex, pageNumber: 1 }));
    const byId = new Map(docs.flatMap((d) => rows(d.id)).map((r) => [r.id, r]));
    DocumentChunkRepo.findIdsByDocument = (async (docId: string) => { reads++; return rows(docId).map((r) => r.id); }) as any;
    DocumentChunkRepo.findTextsByIds = (async (ids: string[]) => ids.map((id) => byId.get(id)!)) as any;
  };
  const run = (fn: () => Promise<unknown>) =>
    caseRefreshInputs.run({ caseId: "c", workerId: "w", corpus: { key: "k", mapKey: "m" } as any }, fn);

  it("reads the documents once for every step in the same run, with each step getting its own lists", async () => {
    stub();
    const [first, second] = await run(() => Promise.all([buildFactExcerptPack(docs), buildFactExcerptPack(docs)]));
    expect(reads).to.equal(docs.length);
    expect(first.text).to.equal(second.text);
    first.chunkIds.push("changed");
    expect(second.chunkIds).not.to.include("changed");
  });

  it("builds a new pack for other documents, another fillTo, another run, or outside a refresh", async () => {
    stub();
    await run(async () => {
      await buildFactExcerptPack(docs);
      await buildFactExcerptPack(docs.slice(0, 1));
      await buildFactExcerptPack(docs, 10);
    });
    expect(reads).to.equal(2 + 1 + 2);
    stub();
    await run(() => buildFactExcerptPack(docs));
    await buildFactExcerptPack(docs);
    await buildFactExcerptPack(docs);
    expect(reads).to.equal(3 * docs.length);
  });
});
