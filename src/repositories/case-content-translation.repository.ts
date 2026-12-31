import { createHash } from "node:crypto";
import prisma from "../lib/prisma";
import type { TranslationLanguage } from "../utils/case-content-translation";

const hashOf = (line: string) => createHash("sha256").update(line).digest("hex");

/** CaseContentTranslation: a KR case's pane lines in the other app language (#963). */
export default class CaseContentTranslationRepo {
  /** The saved translations of `lines` into `language`, by line. */
  static async find(caseId: string, language: TranslationLanguage, lines: readonly string[]): Promise<Map<string, string>> {
    if (!lines.length) return new Map();
    const rows = await prisma.caseContentTranslation.findMany({
      where: { caseId, language, sourceHash: { in: [...new Set(lines.map(hashOf))] } },
      select: { source: true, text: true },
    });
    return new Map(rows.map((row) => [row.source, row.text]));
  }

  static async save(caseId: string, language: TranslationLanguage, translations: ReadonlyMap<string, string>): Promise<void> {
    if (!translations.size) return;
    await prisma.caseContentTranslation.createMany({
      data: [...translations].map(([source, text]) => ({ caseId, language, sourceHash: hashOf(source), source, text })),
      skipDuplicates: true,
    });
  }

  /** Drops the translations of lines the case no longer shows (regenerated or edited since). */
  static async keepOnly(caseId: string, language: TranslationLanguage, lines: readonly string[]): Promise<void> {
    await prisma.caseContentTranslation.deleteMany({
      where: { caseId, language, sourceHash: { notIn: [...new Set(lines.map(hashOf))] } },
    });
  }
}
