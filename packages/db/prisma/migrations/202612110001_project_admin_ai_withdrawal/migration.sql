BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- Removing project authority permanently withdraws its external AI approvals.
-- Existing identity, membership and suspension withdrawal triggers remain intact.
CREATE FUNCTION "revokeAiDisclosureOnProjectAdminChange"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected "AiDisclosureGrant"%ROWTYPE; actor_id text;
BEGIN
  IF TG_OP='UPDATE' AND NEW."projectId"=OLD."projectId"
    AND NEW."membershipId"=OLD."membershipId" AND NEW."organizationId"=OLD."organizationId" THEN
    RETURN NEW;
  END IF;
  SELECT "userId" INTO actor_id FROM "Membership"
    WHERE id=OLD."membershipId" AND "organizationId"=OLD."organizationId"
      AND role NOT IN ('OWNER','ADMIN');
  IF actor_id IS NOT NULL THEN
    FOR affected IN UPDATE "AiDisclosureGrant" SET "revokedAt"=CURRENT_TIMESTAMP,
      enabled=false, version=version+1
      WHERE "organizationId"=OLD."organizationId" AND "projectId"=OLD."projectId"
        AND "approvedByUserId"=actor_id AND "revokedAt" IS NULL RETURNING *
    LOOP
      INSERT INTO "AiDisclosureAudit" (id,"organizationId","projectId","grantId","actorId",event,reason,"policyVersion","classificationVersion")
      VALUES (gen_random_uuid()::text,affected."organizationId",affected."projectId",affected.id,
        affected."approvedByUserId",'GRANT_REVOKED','AUTHORIZATION_WITHDRAWN',1,affected."classificationVersion");
    END LOOP;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "AiDisclosure_project_admin_withdrawal" AFTER UPDATE OR DELETE ON "ProjectAdministrator"
  FOR EACH ROW EXECUTE FUNCTION "revokeAiDisclosureOnProjectAdminChange"();
COMMIT;
