-- The lawyer a client chose before their case existed, kept on the case (ilovelawyer-client#394).
ALTER TABLE "Case" ADD COLUMN "chosenLawyerId" TEXT;
CREATE INDEX "Case_chosenLawyerId_idx" ON "Case"("chosenLawyerId");
ALTER TABLE "Case" ADD CONSTRAINT "Case_chosenLawyerId_fkey" FOREIGN KEY ("chosenLawyerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
