-- A finished purge deletes the case, so a case still marked as started is one whose purge failed
-- before #273 (it was marked before the remote erasure). Hand those back so Delete now works again.
UPDATE "Case" SET "clientPurgeStarted" = false WHERE "clientPurgeStarted" = true;
