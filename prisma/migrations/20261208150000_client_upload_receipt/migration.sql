CREATE TABLE "ClientUploadReceipt" (
    "caseId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "response" JSONB NOT NULL,
    CONSTRAINT "ClientUploadReceipt_pkey" PRIMARY KEY ("caseId", "workspaceId", "clientId", "keyHash"),
    CONSTRAINT "ClientUploadReceipt_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
