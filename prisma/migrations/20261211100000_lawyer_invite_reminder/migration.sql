-- When the "invitation expires soon" email went to the lawyer (#835). A resend clears it.
ALTER TABLE "LawyerInvite" ADD COLUMN "reminderSentAt" TIMESTAMP(3);
