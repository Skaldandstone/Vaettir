import { TRPCError } from "@trpc/server";
import { Prisma, type PrismaClient } from "@vaettir/db";
import type { ClerkClient } from "@clerk/backend";
import { identityConfigurationSchema } from "@vaettir/core";
import { requireIdentityAdministrator } from "./identityDirectorySettings.js";
import type { IdentityActor } from "./identityAccessPolicy.js";
import { localIdentityPublicationAvailable } from "./identityAccessPolicy.js";
import { identityProviderSetup } from "./identityProviderSetup.js";
import { createIdentityDirectoryGroupReader, readIdentityDirectoryCandidates } from "./identityDirectoryGroupReader.js";
import { directoryMappingsSchema } from "./identityDirectoryMappingSchema.js";
import { recordAudit } from "./auditLog.js";

const unavailable=()=>new TRPCError({code:"PRECONDITION_FAILED",message:"Review the provider connection and retry. No access was changed."});
export async function identityProviderOrganizations(db:PrismaClient,actor:IdentityActor,organizationId:string,provider:ClerkClient){
  await requireIdentityAdministrator(db,actor,organizationId);
  const list=await provider.users.getOrganizationMembershipList({userId:actor.clerkSubject!,limit:100});
  if(list.totalCount!==list.data.length)throw unavailable();
  await requireIdentityAdministrator(db,actor,organizationId);
  return list.data.filter(item=>item.publicUserData?.userId===actor.clerkSubject&&item.permissions.includes("org:sys_entconns:manage"))
    .map(item=>({id:item.organization.id,name:item.organization.name}));
}
export async function bindIdentityProvider(db:PrismaClient,actor:IdentityActor,input:{organizationId:string;clerkOrganizationId:string},provider:ClerkClient){
  if(!(await identityProviderOrganizations(db,actor,input.organizationId,provider)).some(item=>item.id===input.clerkOrganizationId))throw unavailable();
  return db.$transaction(async tx=>{
    await requireIdentityAdministrator(tx,actor,input.organizationId);
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${input.organizationId} FOR UPDATE`;
    const old=await tx.identityProviderBinding.findUnique({where:{organizationId:input.organizationId}});
    if(old){if(old.clerkOrganizationId!==input.clerkOrganizationId||!old.setupEnabled)throw unavailable();return {revision:old.revision};}
    const row=await tx.identityProviderBinding.create({data:{organizationId:input.organizationId,clerkOrganizationId:input.clerkOrganizationId,setupEnabled:true}});
    await recordAudit(tx,{organizationId:input.organizationId,actorId:actor.userId,entityType:"IdentityProviderBinding",entityId:input.organizationId,action:"CREATE",summary:"Linked the reviewed identity organization",metadata:{clerkOrganizationId:input.clerkOrganizationId}});
    return {revision:row.revision};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}
export async function identityDirectoryCandidates(db:PrismaClient,actor:IdentityActor,organizationId:string,provider:ClerkClient){
  const setup=await identityProviderSetup(db,actor,organizationId,provider);
  if(setup.status!=="ready")return [];
  const secretKey=process.env.CLERK_SECRET_KEY;if(!secretKey)throw unavailable();
  const assertCurrent=async()=>{
    await requireIdentityAdministrator(db,actor,organizationId);
    const current=await db.identityProviderBinding.findUnique({where:{organizationId}});
    if(!current?.setupEnabled||current.revision!==setup.revision||current.clerkOrganizationId!==setup.clerkOrganizationId)throw unavailable();
  };
  // SSO activation and directory activation are independent. The directory's
  // own enabled/paused state is verified before setup, mapping and every sync.
  return readIdentityDirectoryCandidates({secretKey,connectionIds:setup.connections.map(item=>item.id),assertCurrent});
}
export async function prepareIdentityDirectory(db:PrismaClient,actor:IdentityActor,input:{organizationId:string;directoryId:string},provider:ClerkClient){
  const binding=await db.identityProviderBinding.findUnique({where:{organizationId:input.organizationId}});
  const candidate=(await identityDirectoryCandidates(db,actor,input.organizationId,provider)).find(item=>item.id===input.directoryId);
  const instanceId=process.env.VAETTIR_IDENTITY_PROVIDER_INSTANCE;
  if(!candidate?.enabled||candidate.paused||!instanceId)throw unavailable();
  return db.$transaction(async tx=>{
    await requireIdentityAdministrator(tx,actor,input.organizationId);
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${input.organizationId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "organizationId" FROM "IdentityProviderBinding" WHERE "organizationId"=${input.organizationId} FOR SHARE`;
    const currentBinding=await tx.identityProviderBinding.findUnique({where:{organizationId:input.organizationId}});
    if(!binding?.setupEnabled||!currentBinding?.setupEnabled||currentBinding.revision!==binding.revision||currentBinding.clerkOrganizationId!==binding.clerkOrganizationId)throw unavailable();
    const existing=await tx.identityDirectoryConnection.findUnique({where:{providerInstanceId_providerDirectoryId:{providerInstanceId:instanceId,providerDirectoryId:candidate.id}}});
    if(existing){if(existing.organizationId!==input.organizationId||existing.providerConnectionId!==candidate.connectionId)throw unavailable();return{id:existing.id};}
    const row=await tx.identityDirectoryConnection.create({data:{organizationId:input.organizationId,providerInstanceId:instanceId,providerConnectionId:candidate.connectionId,providerDirectoryId:candidate.id,observationLeaseSeconds:900}});
    await recordAudit(tx,{organizationId:input.organizationId,actorId:actor.userId,entityType:"IdentityDirectoryConnection",entityId:row.id,action:"CREATE",summary:"Prepared a directory connection; access remains off",metadata:{directoryId:candidate.id,connectionId:candidate.connectionId}});
    return{id:row.id};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}
export async function identityDirectoryGroups(db:PrismaClient,actor:IdentityActor,organizationId:string,connectionId:string,provider:ClerkClient){
  const connection=await db.identityDirectoryConnection.findFirst({where:{id:connectionId,organizationId}});
  if(!connection)throw unavailable();
  const candidate=(await identityDirectoryCandidates(db,actor,organizationId,provider)).find(item=>item.id===connection.providerDirectoryId&&item.connectionId===connection.providerConnectionId);
  if(!candidate?.enabled||candidate.paused)throw unavailable();
  return createIdentityDirectoryGroupReader({directoryId:connection.providerDirectoryId,enterpriseConnectionId:connection.providerConnectionId,secretKey:process.env.CLERK_SECRET_KEY!,assertCurrent:async()=>{
    await requireIdentityAdministrator(db,actor,organizationId);
    const current=await db.identityDirectoryConnection.findFirst({where:{id:connectionId,organizationId,revision:connection.revision}});if(!current)throw unavailable();
  }}).readGroups();
}
export async function activateIdentityDirectory(db:PrismaClient,actor:IdentityActor,input:{organizationId:string;connectionId:string;expectedRevision:number;mappings:unknown},provider:ClerkClient){
  if(!localIdentityPublicationAvailable(input.organizationId))throw unavailable();
  const binding=await db.identityProviderBinding.findUnique({where:{organizationId:input.organizationId}});
  const mappings=directoryMappingsSchema.parse(input.mappings);
  if(!mappings.length)throw unavailable();
  const groups=await identityDirectoryGroups(db,actor,input.organizationId,input.connectionId,provider);
  return db.$transaction(async tx=>{
    await requireIdentityAdministrator(tx,actor,input.organizationId);
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${input.organizationId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "organizationId" FROM "IdentityProviderBinding" WHERE "organizationId"=${input.organizationId} FOR SHARE`;
    const currentBinding=await tx.identityProviderBinding.findUnique({where:{organizationId:input.organizationId}});
    if(!binding?.setupEnabled||!currentBinding?.setupEnabled||currentBinding.revision!==binding.revision||currentBinding.clerkOrganizationId!==binding.clerkOrganizationId)throw unavailable();
    const policy=await tx.identityAccessPolicy.findUnique({where:{organizationId:input.organizationId}});
    const roles=policy?identityConfigurationSchema.parse(policy.configuration).roles:[];
    const projects=await tx.project.findMany({where:{organizationId:input.organizationId},select:{id:true}});
    if(mappings.some(mapping=>!groups.some(group=>group.id===mapping.externalGroupId)||!roles.some(role=>role.id===mapping.roleId)||(mapping.scope.kind==="projects"&&mapping.scope.projectIds.some(id=>!projects.some(project=>project.id===id)))))throw unavailable();
    const changed=await tx.identityDirectoryConnection.updateMany({where:{id:input.connectionId,organizationId:input.organizationId,revision:input.expectedRevision,enabled:false},data:{enabled:true,mappings,revision:{increment:1},lastSyncError:null}});
    if(changed.count!==1)throw new TRPCError({code:"CONFLICT",message:"Reload directory status before enabling."});
    await recordAudit(tx,{organizationId:input.organizationId,actorId:actor.userId,entityType:"IdentityDirectoryConnection",entityId:input.connectionId,action:"UPDATE",summary:"Enabled reviewed directory mappings; awaiting verified sync",metadata:{previousRevision:input.expectedRevision,mappingCount:mappings.length}});
    return{revision:input.expectedRevision+1};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}
