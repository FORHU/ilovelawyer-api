-- The client app's sign-in by email code (B3): the code's hash, expiry, wrong tries and when it was sent.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "signInCodeAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "signInCodeExpiry" TIMESTAMP(3),
ADD COLUMN     "signInCodeHash" TEXT,
ADD COLUMN     "signInCodeSentAt" TIMESTAMP(3);
