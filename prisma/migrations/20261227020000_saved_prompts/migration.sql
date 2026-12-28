-- Saved prompts for a lawyer or their firm (PH lawyer features plan, feature 15).
CREATE TYPE "SavedPromptScope" AS ENUM ('PERSONAL', 'FIRM');
CREATE TYPE "SavedPromptUse" AS ENUM ('CHAT', 'DRAFT');

CREATE TABLE "SavedPrompt" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT,
    "organizationId" TEXT,
    "userId" TEXT NOT NULL,
    "scope" "SavedPromptScope" NOT NULL DEFAULT 'PERSONAL',
    "title" VARCHAR(120) NOT NULL,
    "body" TEXT NOT NULL,
    "area" VARCHAR(60),
    "use" "SavedPromptUse" NOT NULL DEFAULT 'CHAT',
    "templateKey" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedPrompt_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SavedPrompt_userId_archivedAt_idx" ON "SavedPrompt"("userId", "archivedAt");
CREATE INDEX "SavedPrompt_organizationId_scope_archivedAt_idx" ON "SavedPrompt"("organizationId", "scope", "archivedAt");
ALTER TABLE "SavedPrompt" ADD CONSTRAINT "SavedPrompt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SavedPrompt" ADD CONSTRAINT "SavedPrompt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
