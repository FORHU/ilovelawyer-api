-- Existing sites retain their duration. Recorded lawyer end dates are untouched.
ALTER TABLE "Tenant" ADD COLUMN "planTrialDays" INTEGER NOT NULL DEFAULT 14
  CONSTRAINT "Tenant_planTrialDays_positive" CHECK ("planTrialDays" > 0);
