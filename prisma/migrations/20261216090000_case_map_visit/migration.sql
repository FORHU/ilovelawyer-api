-- The client's last visit to a case's map (the client app's Graph tab), so items added since show as New.
-- CreateTable
CREATE TABLE "CaseMapVisit" (
    "caseId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "visitedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseMapVisit_pkey" PRIMARY KEY ("caseId","userId")
);

-- CreateIndex
CREATE INDEX "CaseMapVisit_userId_idx" ON "CaseMapVisit"("userId");

-- AddForeignKey
ALTER TABLE "CaseMapVisit" ADD CONSTRAINT "CaseMapVisit_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseMapVisit" ADD CONSTRAINT "CaseMapVisit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
