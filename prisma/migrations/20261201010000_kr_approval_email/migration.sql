CREATE TABLE "kr_approval_emails" (
    "notification_id" TEXT PRIMARY KEY REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sent_at" TIMESTAMP(3)
);

CREATE INDEX "kr_approval_emails_sent_at_next_attempt_at_idx"
    ON "kr_approval_emails"("sent_at", "next_attempt_at");
