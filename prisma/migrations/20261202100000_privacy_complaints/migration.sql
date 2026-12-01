ALTER TABLE "SupportTicket"
  ADD COLUMN "privacyRequestId" TEXT,
  ADD COLUMN "privacyRequesterRole" "Role",
  ADD COLUMN "privacyDueAt" TIMESTAMP(3),
  ADD COLUMN "privacyAcknowledgedAt" TIMESTAMP(3),
  ADD COLUMN "privacyRoutedAt" TIMESTAMP(3),
  ADD COLUMN "privacyAckNextAt" TIMESTAMP(3),
  ADD COLUMN "privacyRouteNextAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "SupportTicket_userId_privacyRequestId_key" ON "SupportTicket"("userId", "privacyRequestId");
CREATE INDEX "SupportTicket_privacyAckNextAt_idx" ON "SupportTicket"("privacyAckNextAt");
CREATE INDEX "SupportTicket_privacyRouteNextAt_idx" ON "SupportTicket"("privacyRouteNextAt");
