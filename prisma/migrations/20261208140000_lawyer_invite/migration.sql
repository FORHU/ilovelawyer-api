-- Admin invitations to lawyers (LawyerInviteSvc, docs/adr/0023): solo, application verified on
-- submission, and a free trial of the admin's chosen length.

-- CreateEnum
CREATE TYPE "LawyerInviteStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED');

-- CreateTable
CREATE TABLE "LawyerInvite" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "trialDays" INTEGER NOT NULL,
    "status" "LawyerInviteStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "invitedById" TEXT,
    "acceptedById" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LawyerInvite_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LawyerInvite_trialDays_positive" CHECK ("trialDays" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "LawyerInvite_tokenHash_key" ON "LawyerInvite"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "LawyerInvite_acceptedById_key" ON "LawyerInvite"("acceptedById");

-- CreateIndex
CREATE INDEX "LawyerInvite_email_tenantId_status_idx" ON "LawyerInvite"("email", "tenantId", "status");

-- CreateIndex
CREATE INDEX "LawyerInvite_tenantId_createdAt_idx" ON "LawyerInvite"("tenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "LawyerInvite" ADD CONSTRAINT "LawyerInvite_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LawyerInvite" ADD CONSTRAINT "LawyerInvite_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LawyerInvite" ADD CONSTRAINT "LawyerInvite_acceptedById_fkey" FOREIGN KEY ("acceptedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

