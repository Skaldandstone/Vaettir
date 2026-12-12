ALTER TABLE "IdentityDirectoryConnection"
  ADD COLUMN "lastSyncAt" TIMESTAMP(3),
  ADD COLUMN "lastSyncError" TEXT;
