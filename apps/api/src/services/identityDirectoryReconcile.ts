import { Prisma, type PrismaClient } from "@vaettir/db";
import type { ClerkClient } from "@clerk/backend";
import { createIdentityDirectoryGroupReader } from "./identityDirectoryGroupReader.js";
import { createIdentityDirectoryStore } from "./identityDirectoryStore.js";

/** Provider reads never trust email/domain matches or webhook payloads as grants.
 * Native memberships/seats remain independently reviewed. New source bindings
 * use only the exact Clerk subject already attached to that native membership. */
export async function reconcileIdentityDirectory(db: PrismaClient, connectionId: string, options: {
  instanceId: string; secretKey: string; provider: Pick<ClerkClient, "enterpriseConnections">; fetch?: typeof fetch;
}) {
  const connection = await db.identityDirectoryConnection.findUnique({ where: { id: connectionId }, include: { organization: { include: { identityProviderBinding: true } } } });
  const unavailable = () => new Error("Directory sync unavailable. Existing observations will expire; retry after reviewing provider status.");
  const binding = connection?.organization.identityProviderBinding;
  if (!connection?.enabled || connection.organization.suspendedAt || !binding?.setupEnabled || connection.providerInstanceId !== options.instanceId) throw unavailable();
  const providerConnection = await options.provider.enterpriseConnections.getEnterpriseConnection(connection.providerConnectionId);
  if (!providerConnection.active || providerConnection.organizationId !== binding.clerkOrganizationId) throw unavailable();
  async function assertCurrent() {
    const current = await db.identityDirectoryConnection.findUnique({ where: { id: connectionId }, include: { organization: { include: { identityProviderBinding: true } } } });
    if (!current?.enabled || current.revision !== connection!.revision || current.organization.suspendedAt ||
      !current.organization.identityProviderBinding?.setupEnabled || current.organization.identityProviderBinding.revision !== binding!.revision ||
      current.organization.identityProviderBinding.clerkOrganizationId !== binding!.clerkOrganizationId) throw unavailable();
  }
  const reader = createIdentityDirectoryGroupReader({ directoryId: connection.providerDirectoryId, enterpriseConnectionId: connection.providerConnectionId,
    secretKey: options.secretKey, fetch: options.fetch, assertCurrent });
  const store = createIdentityDirectoryStore(db);
  const members = await db.membership.findMany({ where: { organizationId: connection.organizationId }, orderBy: { userId: "asc" }, take: 1001,
    select: { userId: true, user: { select: { clerkUserId: true, apiKeyIdentity: {select:{id:true}} } } } });
  if (members.length > 1000) throw unavailable();
  let synced = 0, failed = 0;
  for (const member of members) {
    if (member.user.apiKeyIdentity) continue;
    try {
      await assertCurrent();
      let subject = await db.identityDirectorySubject.findUnique({ where: { organizationId_connectionId_userId: {
        organizationId: connection.organizationId, connectionId, userId: member.userId } } });
      if (!subject) {
        const observed = await reader.readSubject(member.user.clerkUserId);
        if (!observed) continue;
        // A concurrent native membership deletion, connection disable/rebind or
        // identity replacement must win over enrollment; no native role writes.
        subject = await db.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${connection.organizationId} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM "Membership" WHERE "organizationId"=${connection.organizationId} AND "userId"=${member.userId} FOR UPDATE`;
          const [current, membership] = await Promise.all([
            tx.identityDirectoryConnection.findUnique({where:{id:connectionId},include:{organization:true}}),
            tx.membership.findUnique({where:{organizationId_userId:{organizationId:connection.organizationId,userId:member.userId}},include:{user:true}}),
          ]);
          if (!current?.enabled || current.revision !== connection.revision || current.organization.suspendedAt || membership?.user.clerkUserId !== member.user.clerkUserId) throw unavailable();
          return tx.identityDirectorySubject.upsert({where:{organizationId_connectionId_userId:{organizationId:connection.organizationId,connectionId,userId:member.userId}},
            create:{organizationId:connection.organizationId,connectionId,userId:member.userId,clerkSubject:member.user.clerkUserId,externalSubjectId:observed.externalSubjectId,enabled:true}, update:{} });
        }, {isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
      }
      if (!subject.enabled) continue; // Explicit local withdrawal is not undone.
      const ticket = await store.reserve({organizationId:connection.organizationId,subjectId:subject.id});
      const observed = await reader.readSubject(subject.clerkSubject,subject.externalSubjectId);
      if (!observed) throw unavailable();
      await store.commit(ticket,{...observed,providerInstanceId:connection.providerInstanceId,providerConnectionId:connection.providerConnectionId,providerDirectoryId:connection.providerDirectoryId});
      synced++;
    } catch { failed++; } // Never emit private provider payloads/credentials.
  }
  await assertCurrent();
  await db.identityDirectoryConnection.updateMany({where:{id:connectionId,revision:connection.revision,enabled:true},data:{
    lastSyncAt:failed===0?new Date():undefined,lastSyncError:failed?`${failed} member checks unavailable. Review before retrying.`:null,
  }});
  return {synced,failed};
}
