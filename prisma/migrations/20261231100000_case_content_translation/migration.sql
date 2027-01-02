-- CreateTable
CREATE TABLE "CaseContentTranslation" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseContentTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CaseContentTranslation_caseId_language_sourceHash_key" ON "CaseContentTranslation"("caseId", "language", "sourceHash");

-- AddForeignKey
ALTER TABLE "CaseContentTranslation" ADD CONSTRAINT "CaseContentTranslation_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE;
