import prisma from "../lib/prisma";
import DocumentChunkRepo from "../repositories/document-chunk.repository";

type Passage = Awaited<ReturnType<typeof DocumentChunkRepo.findTextsByIds>>[number];

function words(text: string) {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function koreanStem(word: string) {
  return word.length >= 3 ? word.replace(/(?:에서는|으로는|에서|으로|에게|은|는|이|가|을|를|에|의|와|과)$/u, "") : word;
}

// Search decrypted text when vector ranking is unavailable. Keep the highest scoring passages
// across the whole file so a clause on the last page can beat boilerplate on the first page.
export async function matchingIntakePassages(documentIds: string[], query: string, limit = 8) {
  const terms = [...new Set(words(query).filter(t => t.length > 1 || /\d/u.test(t)))].slice(0, 32);
  if (!terms.length || !documentIds.length) return [];
  const ranked: { score: number; passage: Passage }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const rows: { id: string }[] = await prisma.caseDocumentChunk.findMany({
      where: { caseDocumentId: { in: documentIds }, caseDocument: {status: "ACTIVE", ragStatus: "READY"} },
      select: { id: true }, orderBy: { id: "asc" }, take: 128,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    });
    if (!rows.length) break;
    const passages = await DocumentChunkRepo.findTextsByIds(rows.map(row => row.id));
    for (const passage of passages) {
      const tokens = new Set(words(passage.chunkText).map(koreanStem));
      const score = terms.reduce((sum, term) => {
        // A Korean noun in a question and a passage can carry different particles.
        const present = tokens.has(koreanStem(term));
        return present ? sum + Math.min(term.length, 12) : sum;
      }, 0);
      if (!score || (ranked.length === limit && score <= ranked[limit - 1].score)) continue;
      // The matching clause may be near the end even of one oversized OCR chunk.
      const plain = passage.chunkText.toLowerCase();
      const firstHit = [...terms].sort((a, b) => b.length - a.length).map(t => plain.indexOf(koreanStem(t))).find(i => i >= 0) ?? 0;
      const start = Math.max(0, firstHit - 600);
      ranked.push({ score, passage: { ...passage, chunkText: passage.chunkText.slice(start, start + 2200) } });
      ranked.sort((a, b) => b.score - a.score);
      if (ranked.length > limit) ranked.pop();
    }
    cursor = rows[rows.length - 1].id;
    if (rows.length < 128) break;
  }
  return ranked.map(item => item.passage);
}
