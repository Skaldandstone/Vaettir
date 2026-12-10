import { assertProjectAdministrator, hasProjectAdministration } from "../services/projectAdministration.js";
import { z } from "@vaettir/core/dist/validation.js";
import {TRPCError} from "@trpc/server";
import {Prisma} from "@vaettir/db";
import {router,protectedProcedure,requireProjectAccess,type Context} from "../trpc.js";
import {encryptToken,decryptToken} from "../services/tokenEncryption.js";
import {hashOAuthState} from "../services/gitlabRepositoryOAuth.js";
import {jiraCatalogSchema,jiraProjectSchema,listJiraProjects,listJiraReleases} from "../services/jiraSourceConnection.js";
import {jiraOAuthCredentials,atlassianStorageReady,disconnectAtlassian,maintainAtlassian} from "../services/atlassianOAuthConnection.js";
import {atlassianApplication} from "../services/atlassianOAuth.js";
import {listJiraIssuePage} from "../services/jiraIssueIntake.js";
import {jiraPlanningTags,suggestJiraReleaseChecks} from "../services/jiraReleasePlanning.js";

const projectInput=z.object({projectId:z.string()});
const cursor=z.number().int().min(1).max(1000000);
const catalogSchema=jiraCatalogSchema.and(z.object({cursors:z.array(cursor).max(10)}));
const receiptsSchema=z.array(z.object({requestId:z.string().uuid(),hash:z.string(),count:z.number()})).max(50);
const cipherSchema=z.object({ciphertext:z.string(),iv:z.string(),authTag:z.string()});
const credentialSchema=z.object({siteUrl:z.string().max(300),email:z.string().email().max(254).refine(v=>!v.includes(":")),apiToken:z.string().min(1).max(10000).regex(/^[!-~]+$/)});
const storageReady=()=>{try{encryptToken("availability-probe");return true;}catch{return false;}};
export async function editor(ctx:Context,projectId:string){
  if(!ctx.user)throw new TRPCError({code:"UNAUTHORIZED"});
  const access=await requireProjectAccess({...ctx,user:ctx.user},projectId,"EDITOR");
  if(access.membership.seatType!=="FULL")throw new TRPCError({code:"FORBIDDEN",message:"A full editor seat is required."});
  return access;
}
export async function liveEditor(tx:Prisma.TransactionClient,orgId:string,actorId:string,projectId?:string){
  const orgs=await tx.$queryRaw<Array<{suspendedAt:Date|null}>>`SELECT "suspendedAt" FROM "Organization" WHERE id=${orgId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Membership" WHERE "organizationId"=${orgId} AND "userId"=${actorId} FOR UPDATE`;
  const member=await tx.membership.findUnique({where:{organizationId_userId:{organizationId:orgId,userId:actorId}}});
  if (projectId) await assertProjectAdministrator(tx,projectId,orgId,actorId);
  if(!orgs[0]||orgs[0].suspendedAt||!member||member.seatType!=="FULL"||!["OWNER","ADMIN","EDITOR"].includes(member.role))throw new TRPCError({code:"FORBIDDEN",message:"Workspace access changed. Refresh before connecting."});
}
export async function own(ctx:Context,id:string){
  let row=await ctx.prisma.ticketSourceConnection.findFirst({where:{id,provider:"jira",actorId:ctx.user!.id}});
  if(!row)throw new TRPCError({code:"NOT_FOUND"});
  const {project}=await editor(ctx,row.projectId);
  if(project.organizationId!==row.organizationId)throw new TRPCError({code:"NOT_FOUND"});
  if(row.oauthConnectionId){
    await maintainAtlassian(ctx,row.oauthConnectionId);
    row=await ctx.prisma.ticketSourceConnection.findFirstOrThrow({where:{id,provider:"jira",actorId:ctx.user!.id}});
  }
  return row;
}
export function verified(row:{status:string;tokenExpiresAt:Date|null;encryptedToken:unknown}){
  if(row.status!=="VERIFIED"||!row.encryptedToken||!row.tokenExpiresAt||row.tokenExpiresAt.getTime()<=Date.now()+30000)throw new TRPCError({code:"PRECONDITION_FAILED",message:"Verify Jira access again. Previously approved scope is retained."});
}
export const decrypt=(token:unknown)=>credentialSchema.parse(JSON.parse(decryptToken(cipherSchema.parse(token))));
export const ticketCredentials=async(ctx:Context,row:Awaited<ReturnType<typeof own>>)=>row.oauthConnectionId?jiraOAuthCredentials(ctx,row):decrypt(row.encryptedToken);

export const jiraConnectionsRouter=router({
  capabilities:protectedProcedure.input(projectInput).query(async({ctx,input})=>{
    const {membership}=await requireProjectAccess(ctx,input.projectId);
    return {credentialStorageReady:storageReady(),tokenImplemented:false,legacyAccessAvailable:true,oauthAvailable:!!atlassianApplication()&&atlassianStorageReady(),scopedTokensAvailable:false,selfHostedAvailable:false,issueImportAvailable:true,canConnect:await hasProjectAdministration(ctx.prisma,input.projectId,membership)};
  }),
  mine:protectedProcedure.input(projectInput).query(async({ctx,input})=>{
    await editor(ctx,input.projectId);
    let rows=await ctx.prisma.ticketSourceConnection.findMany({where:{projectId:input.projectId,actorId:ctx.user.id,provider:"jira"},orderBy:{createdAt:"desc"},take:20});
    for(const row of rows)if(row.oauthConnectionId)await maintainAtlassian(ctx,row.oauthConnectionId);
    if(rows.some(row=>row.oauthConnectionId))rows=await ctx.prisma.ticketSourceConnection.findMany({where:{projectId:input.projectId,actorId:ctx.user.id,provider:"jira"},orderBy:{createdAt:"desc"},take:20});
    return rows.map(row=>({id:row.id,oauthConnectionId:row.oauthConnectionId,status:row.status==="VERIFIED"&&(!row.tokenExpiresAt||row.tokenExpiresAt.getTime()<=Date.now()+30000)||row.status==="VERIFYING"&&row.authorizationExpiresAt.getTime()<=Date.now()?"EXPIRED":row.status,workspace:catalogSchema.safeParse(row.catalog).data?.workspace??null,approvedProjects:z.array(jiraProjectSchema).parse(row.approvedProjects),approvedAt:row.approvedAt,siteUrl:row.providerOrigin}));
  }),
  releases:protectedProcedure.input(projectInput.extend({
    id:z.string(),
    jiraProjectId:z.string().regex(/^[1-9]\d{0,31}$/),
    after:cursor.nullable().default(null),
  })).query(async({ctx,input})=>{
    const row=await own(ctx,input.id);
    if(row.projectId!==input.projectId||!z.array(jiraProjectSchema).parse(row.approvedProjects)
      .some(project=>project.id===input.jiraProjectId&&new URL(project.url).origin===row.providerOrigin)){
      throw new TRPCError({code:"NOT_FOUND"});
    }
    verified(row);
    await ctx.prisma.$transaction(tx=>liveEditor(tx,row.organizationId,ctx.user.id));
    const credentials=await ticketCredentials(ctx,row);
    let page;
    try{
      page=await listJiraReleases(credentials,input.jiraProjectId,input.after??0);
    }catch{
      throw new TRPCError({code:"BAD_REQUEST",message:"Jira releases are unavailable. Check access to this Jira project."});
    }
    const current=await own(ctx,row.id);
    if(current.version!==row.version)throw new TRPCError({code:"CONFLICT",message:"Jira access changed. Refresh and try again."});
    verified(current);
    if(current.oauthConnectionId)await ticketCredentials(ctx,current);
    await ctx.prisma.$transaction(tx=>liveEditor(tx,row.organizationId,ctx.user.id));
    return page;
  }),
  releasePlanPreview:protectedProcedure.input(projectInput.extend({
    id:z.string(),
    jiraProjectId:z.string().regex(/^[1-9]\d{0,31}$/),
    releaseId:z.string().regex(/^[1-9]\d{0,31}$/),
    approveIssueRead:z.literal(true),
  })).mutation(async({ctx,input})=>{
    const row=await own(ctx,input.id);
    if(row.projectId!==input.projectId||!z.array(jiraProjectSchema).parse(row.approvedProjects)
      .some(project=>project.id===input.jiraProjectId&&new URL(project.url).origin===row.providerOrigin)){
      throw new TRPCError({code:"NOT_FOUND"});
    }
    const authorize=async()=>{
      const current=await own(ctx,row.id);
      if(current.version!==row.version)throw new TRPCError({code:"CONFLICT",message:"Jira access changed. Refresh and try again."});
      verified(current);
      await ctx.prisma.$transaction(tx=>liveEditor(tx,row.organizationId,ctx.user.id));
      return ticketCredentials(ctx,current);
    };
    const issues=new Map<string,{issue:Awaited<ReturnType<typeof listJiraIssuePage>>["issues"][number];description:unknown}>();
    const cursors=new Set<string>();
    let next:string|null=null;
    for(let index=0;index<5;index++){
      const credentials=await authorize();
      const page:Awaited<ReturnType<typeof listJiraIssuePage>>=await listJiraIssuePage(credentials,[input.jiraProjectId],next,{releaseId:input.releaseId})
        .catch(()=>{throw new TRPCError({code:"BAD_REQUEST",message:"Could not read Jira release tickets. Check project access and retry."});});
      page.issues.forEach((issue,i)=>issues.set(issue.id,{issue,description:page.descriptions?.[i]}));
      next=page.nextPageToken;
      if(!next)break;
      if(cursors.has(next))throw new TRPCError({code:"BAD_REQUEST",message:"Jira returned a repeated page. Retry the preview."});
      cursors.add(next);
    }
    const rows=[...issues.values()];
    const tags=[...new Set(rows.flatMap(({issue})=>jiraPlanningTags(issue)))];
    const candidates=tags.length ? await ctx.prisma.$queryRaw<Array<{id:string;title:string;tags:string[]}>>`
      SELECT "id", "title", "tags" FROM "TestCase"
      WHERE "projectId" = ${input.projectId} AND NOT "archived" AND "reviewStatus" = 'APPROVED'
        AND EXISTS (SELECT 1 FROM unnest("tags") AS tag(value)
          WHERE lower(btrim(tag.value)) IN (${Prisma.join(tags)}))
      ORDER BY "id" LIMIT 2001
    ` : [];
    await authorize();
    return {
      tickets:rows.map(({issue,description})=>suggestJiraReleaseChecks(issue,description,candidates.slice(0,2000))),
      moreTickets:next!==null,
      moreCandidates:candidates.length>2000,
    };
  }),
  // Retained wire shape for stale clients. New API-token registrations are retired.
  verify:protectedProcedure.input(projectInput.merge(credentialSchema).extend({requestId:z.string().uuid(),approveMetadataAccess:z.literal(true)})).mutation(async({ctx,input}):Promise<{id:string}>=>{
    await editor(ctx,input.projectId);
    throw new TRPCError({code:"PRECONDITION_FAILED",message:"Use browser sign-in to connect Jira. New API tokens are not accepted."});
  }),
  list:protectedProcedure.input(z.object({id:z.string(),after:cursor.nullable().default(null)})).query(async({ctx,input})=>{
    const row=await own(ctx,input.id);verified(row);
    const prior=catalogSchema.parse(row.catalog);
    if(input.after!==null&&!prior.cursors.includes(input.after))throw new TRPCError({code:"BAD_REQUEST",message:"Use the next page from this verified list."});
    const fresh=input.after!==null&&!!row.catalogAt&&row.catalogAt.getTime()>=Date.now()-600000;
    if(input.after!==null&&!fresh)throw new TRPCError({code:"PRECONDITION_FAILED",message:"The catalog expired. Refresh the first page before continuing."});
    await ctx.prisma.$transaction(tx=>liveEditor(tx,row.organizationId,ctx.user.id,row.projectId));
    let result;
    try{result=await listJiraProjects(await ticketCredentials(ctx,row),input.after??0);}catch{throw new TRPCError({code:"BAD_REQUEST",message:"Jira metadata is unavailable. Previously approved scope is retained."});}
    if(result.workspace.id!==row.providerOrigin||result.workspace.id!==prior.workspace.id||result.account.id!==prior.account.id)throw new TRPCError({code:"PRECONDITION_FAILED",message:"Jira account or site changed. Verify access again."});
    if(input.after!==null&&result.hasMore&&result.nextCursor!==null&&(result.nextCursor<=input.after||prior.cursors.includes(result.nextCursor)))throw new TRPCError({code:"BAD_REQUEST",message:"Jira pagination did not advance. Refresh the first page."});
    const projects=new Map((fresh?prior.projects:[]).map(p=>[p.id,p]));
    for(const p of result.projects)projects.set(p.id,p);
    if(projects.size>500)throw new TRPCError({code:"PRECONDITION_FAILED",message:"Review a smaller batch of Jira projects."});
    const cursors=fresh?new Set(prior.cursors):new Set<number>();
    if(result.hasMore&&result.nextCursor!==null)cursors.add(result.nextCursor);
    const bounded=result.hasMore&&(cursors.size>=10||projects.size>=500);
    // Never persist a next page we deliberately did not offer. Hiding the
    // cursor in the UI is not an API pagination limit.
    const catalog=catalogSchema.parse({workspace:result.workspace,account:result.account,projects:[...projects.values()],cursors:bounded?[...cursors].filter(c=>c!==result.nextCursor):[...cursors]});
    const updated=await ctx.prisma.$transaction(async tx=>{
      await liveEditor(tx,row.organizationId,ctx.user.id,row.projectId);
      await tx.$queryRaw`SELECT id FROM "TicketSourceConnection" WHERE id=${row.id} FOR UPDATE`;
      const current=await tx.ticketSourceConnection.findUniqueOrThrow({where:{id:row.id}});verified(current);
      if(current.version!==row.version)throw new TRPCError({code:"CONFLICT",message:"Jira choices changed. Refresh and review again."});
      return tx.ticketSourceConnection.update({where:{id:row.id},data:{catalog,catalogAt:fresh?row.catalogAt:new Date(),version:{increment:1}}});
    });
    return {workspace:result.workspace,account:result.account,projects:result.projects,version:updated.version,catalogReset:!fresh,nextCursor:bounded?null:result.hasMore?result.nextCursor:null,bounded};
  }),
  approve:protectedProcedure.input(z.object({id:z.string(),version:z.number().int().min(1),projectIds:z.array(z.string().regex(/^[1-9]\d{0,31}$/)).min(1).max(100),requestId:z.string().uuid(),approved:z.literal(true)})).mutation(async({ctx,input})=>{
    const row=await own(ctx,input.id);
    if(row.oauthConnectionId)throw new TRPCError({code:"PRECONDITION_FAILED",message:"Review projects in the browser connection before approving."});
    const ids=[...new Set(input.projectIds)].sort();
    const hash=hashOAuthState(JSON.stringify([input.version,ids]));
    return ctx.prisma.$transaction(async tx=>{
      await liveEditor(tx,row.organizationId,ctx.user.id,row.projectId);
      await tx.$queryRaw`SELECT id FROM "TicketSourceConnection" WHERE id=${row.id} FOR UPDATE`;
      const current=await tx.ticketSourceConnection.findUniqueOrThrow({where:{id:row.id}});
      const receipts=receiptsSchema.parse(current.approvalReceipts);
      const receipt=receipts.find(r=>r.requestId===input.requestId);
      if(receipt){if(receipt.hash!==hash)throw new TRPCError({code:"CONFLICT",message:"This approval request changed."});return {savedProjects:receipt.count};}
      verified(current);
      if(current.version!==input.version)throw new TRPCError({code:"CONFLICT",message:"Jira choices changed. Refresh before approving."});
      if(!current.catalogAt||current.catalogAt.getTime()<Date.now()-600000)throw new TRPCError({code:"PRECONDITION_FAILED",message:"Refresh Jira metadata before approving."});
      const catalog=catalogSchema.parse(current.catalog);
      const selected=ids.map(id=>catalog.projects.find(p=>p.id===id));
      if(selected.some(p=>!p))throw new TRPCError({code:"BAD_REQUEST",message:"Choose projects from the verified catalog."});
      if(receipts.length>=50)throw new TRPCError({code:"PRECONDITION_FAILED",message:"Start a new connection to review additional scope."});
      const combined=new Map(z.array(jiraProjectSchema).parse(current.approvedProjects).map(p=>[p.id,p]));
      for(const p of selected)if(p)combined.set(p.id,p);
      if(combined.size>500)throw new TRPCError({code:"PRECONDITION_FAILED",message:"The saved scope reached its safe limit."});
      await tx.ticketSourceConnection.update({where:{id:current.id},data:{approvedProjects:[...combined.values()],approvedAt:new Date(),approvalReceipts:[...receipts,{requestId:input.requestId,hash,count:combined.size}],version:{increment:1}}});
      return {savedProjects:combined.size};
    });
  }),
  forget:protectedProcedure.input(z.object({id:z.string(),confirmed:z.literal(true)})).mutation(async({ctx,input})=>{
    const row=await own(ctx,input.id);
    if(row.oauthConnectionId){await disconnectAtlassian(ctx,row.oauthConnectionId);return {removed:true,providerRevocationRequired:true};}
    await ctx.prisma.$transaction(async tx=>{
      await liveEditor(tx,row.organizationId,ctx.user.id,row.projectId);
      await tx.ticketSourceConnection.update({where:{id:row.id},data:{status:"DISCONNECTED",encryptedToken:Prisma.DbNull,tokenExpiresAt:null,version:{increment:1}}});
    });
    return {removed:true,providerRevocationRequired:true};
  }),
});
