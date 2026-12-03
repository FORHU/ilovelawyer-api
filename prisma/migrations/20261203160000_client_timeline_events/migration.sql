CREATE TABLE "ClientTimelineEvent" (
  "caseId" TEXT NOT NULL REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "id" TEXT NOT NULL,
  "origin" TEXT NOT NULL CHECK ("origin" IN ('CLIENT','STORED','INTAKE')),
  "intakeItemId" TEXT,
  "context" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY ("caseId", "id")
);
CREATE UNIQUE INDEX "ClientTimelineEvent_caseId_intakeItemId_key" ON "ClientTimelineEvent"("caseId", "intakeItemId");
CREATE TABLE "ClientTimelineEventLink" (
  "caseId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('DOCUMENT', 'REFERENCE')),
  "itemId" TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  PRIMARY KEY ("caseId", "eventId", "kind", "itemId"),
  FOREIGN KEY ("caseId", "eventId") REFERENCES "ClientTimelineEvent"("caseId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ClientTimelineEventLink_caseId_kind_itemId_idx" ON "ClientTimelineEventLink"("caseId", "kind", "itemId");
