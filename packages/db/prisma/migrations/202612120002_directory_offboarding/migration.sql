-- Keep source receipts when a native member is removed. A tombstone cannot
-- restore membership; a new native membership requires a reviewed new binding.
ALTER TABLE "IdentityDirectorySubject" ADD COLUMN "nativeMembershipId" TEXT;
UPDATE "IdentityDirectorySubject" s SET "nativeMembershipId"=m.id
 FROM "Membership" m WHERE m."organizationId"=s."organizationId" AND m."userId"=s."userId";
ALTER TABLE "IdentityDirectorySubject" DROP CONSTRAINT "IdentityDirectorySubject_organizationId_userId_fkey";
ALTER TABLE "IdentityDirectorySubject" ADD CONSTRAINT "IdentityDirectorySubject_nativeMembershipId_fkey"
 FOREIGN KEY ("nativeMembershipId") REFERENCES "Membership"(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE FUNCTION vaettir_directory_native_membership_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  SELECT id INTO NEW."nativeMembershipId" FROM "Membership" WHERE "organizationId"=NEW."organizationId" AND "userId"=NEW."userId";
  IF NEW."nativeMembershipId" IS NULL THEN RAISE EXCEPTION 'Directory subject requires current native membership' USING ERRCODE='23503'; END IF;
 END IF;
 IF NEW."nativeMembershipId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "Membership" m WHERE m.id=NEW."nativeMembershipId" AND m."organizationId"=NEW."organizationId" AND m."userId"=NEW."userId") THEN
  RAISE EXCEPTION 'Directory membership must belong to the exact subject and workspace' USING ERRCODE='23503';
 END IF;
 IF TG_OP='UPDATE' AND OLD."nativeMembershipId" IS NOT NULL AND NEW."nativeMembershipId" IS NULL THEN
  NEW.enabled:=false; NEW.active:=false; NEW."externalGroupIds":=ARRAY[]::TEXT[]; NEW.revision:=OLD.revision+1;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER vaettir_directory_native_membership_guard BEFORE INSERT OR UPDATE OF "nativeMembershipId","organizationId","userId"
 ON "IdentityDirectorySubject" FOR EACH ROW EXECUTE FUNCTION vaettir_directory_native_membership_guard();

-- Withdrawing/rebinding the provider must invalidate outstanding observations,
-- including authorization readers that do not perform provider I/O.
CREATE FUNCTION vaettir_directory_provider_binding_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW."clerkOrganizationId",NEW."setupEnabled",NEW.revision) IS DISTINCT FROM
    (OLD."clerkOrganizationId",OLD."setupEnabled",OLD.revision) THEN
  UPDATE "IdentityDirectoryConnection" SET enabled=false,revision=revision+1,
   "lastSyncError"='Provider binding changed. Review the connection before enabling again.'
   WHERE "organizationId"=OLD."organizationId";
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER vaettir_directory_provider_binding_guard AFTER UPDATE OF "clerkOrganizationId","setupEnabled",revision
 ON "IdentityProviderBinding" FOR EACH ROW EXECUTE FUNCTION vaettir_directory_provider_binding_guard();
