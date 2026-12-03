-- DropForeignKey
ALTER TABLE "KrRequestConsent" DROP CONSTRAINT "KrRequestConsent_requestId_fkey";

-- DropForeignKey
ALTER TABLE "SecurityAuditHistoricalMarket" DROP CONSTRAINT "SecurityAuditHistoricalMarket_eventId_fkey";

-- AlterTable
ALTER TABLE "SupportContentDraft" ALTER COLUMN "id" SET DEFAULT 'default';

-- AddForeignKey
ALTER TABLE "KrRequestConsent" ADD CONSTRAINT "KrRequestConsent_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "ClientRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SecurityAuditHistoricalMarket" ADD CONSTRAINT "SecurityAuditHistoricalMarket_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "SecurityAuditEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
