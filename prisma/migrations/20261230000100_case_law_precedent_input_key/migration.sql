-- What Law & Precedent's AI suggestions were last made from (CaseAuthorityAiSvc.inputKey), so a
-- case refresh with the same legal issues and documents does not ask the model again.

-- AlterTable
ALTER TABLE "Case" ADD COLUMN "lawPrecedentInputKey" TEXT;
