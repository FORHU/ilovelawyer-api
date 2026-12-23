-- CreateTable
CREATE TABLE "MessageProposedEdit" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'proposed',
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessageProposedEdit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MessageProposedEdit_messageId_key" ON "MessageProposedEdit"("messageId");

-- CreateIndex
CREATE INDEX "MessageProposedEdit_caseId_idx" ON "MessageProposedEdit"("caseId");

-- AddForeignKey
ALTER TABLE "MessageProposedEdit" ADD CONSTRAINT "MessageProposedEdit_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
