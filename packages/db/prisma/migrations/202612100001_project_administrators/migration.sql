BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- Additive: existing roles, keys and connections retain their scope.
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_id_organizationId_key" UNIQUE ("id", "organizationId");
CREATE TABLE "ProjectAdministrator" (
 "projectId" TEXT NOT NULL,
 "organizationId" TEXT NOT NULL,
 "membershipId" TEXT NOT NULL,
 "grantedById" TEXT NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "ProjectAdministrator_pkey" PRIMARY KEY ("projectId", "membershipId"),
 CONSTRAINT "ProjectAdministrator_projectId_organizationId_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE,
 CONSTRAINT "ProjectAdministrator_membershipId_organizationId_fkey" FOREIGN KEY ("membershipId", "organizationId") REFERENCES "Membership"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ProjectAdministrator_membershipId_idx" ON "ProjectAdministrator"("membershipId");
ALTER TABLE "ApiKey" ADD COLUMN "projectId" TEXT, ADD COLUMN "permissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_projectId_organizationId_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
