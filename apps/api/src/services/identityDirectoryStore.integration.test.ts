import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient, ConstraintCheckedPrismaClient } from "@vaettir/db";
import { createIdentityDirectoryStore, DirectoryObservationConflict, DirectoryObservationUnavailable } from "./identityDirectoryStore.js";
import { reconcileIdentityDirectory } from "./identityDirectoryReconcile.js";
import { activateIdentityDirectory, bindIdentityProvider } from "./identityDirectorySetup.js";
import type { ClerkClient } from "@clerk/backend";
import { publishIdentityDraft, readPublishedLocalAccess, readPublishedIdentityAccess } from "./identityAccessPolicy.js";
import { directorySettings, updateDirectorySettings } from "./identityDirectorySettings.js";
import { testPlansRouter } from "../routers/testPlans.js";
import { testPlanGovernanceRouter } from "../routers/testPlanGovernance.js";
import { requirementsRouter } from "../routers/requirements.js";
import { architectureRouter } from "../routers/architecture.js";
import { testCasesRouter } from "../routers/testCases.js";
import { caseFieldsRouter } from "../routers/caseFields.js";
import { reportSnapshotsRouter } from "../routers/reportSnapshots.js";
import { repositoryConnectionsRouter } from "../routers/repositoryConnections.js";
import { manualRunStartReviewedRouter } from "../routers/manualRunStartReviewed.js";
import { manualCaseResultsRouter } from "../routers/manualCaseResults.js";
import { manualStepExecutionReviewRouter } from "../routers/manualStepExecutionReview.js";
import { manualExecutionRouter } from "../routers/manualExecution.js";
import { startManualRun } from "./manualRunStart.js";
import { hardDeleteOrganization,previewOrgHardDelete } from "./orgHardDelete.js";
import type { Context } from "../trpc.js";

// Do not widen the shared test database admission helper or use its default port.
// This file only runs against the exact cluster created by the dedicated runner.
function fixtureAdmission() {
  const configured = process.env.VAETTIR_IDENTITY_POSTGRES_FIXTURE;
  if (!configured) return false;
  const fixture = realpathSync(configured);
  const local = realpathSync(resolve(process.cwd(), "../../.local"));
  if (!fixture.startsWith(`${local}\\identity-postgres-`)) throw Error("Owned identity fixture required");
  const marker = JSON.parse(readFileSync(join(fixture, "owner.json"), "utf8"));
  const url = new URL(process.env.DATABASE_URL ?? "");
  const pid = readFileSync(join(fixture, "data/postmaster.pid"), "utf8").split(/\r?\n/);
  if (marker.purpose !== "identity-directory-postgres-fixture" || realpathSync(marker.fixture) !== fixture
    || realpathSync(marker.data) !== realpathSync(join(fixture, "data"))
    || !/^vaettir_identity_test_[0-9]{13}$/.test(marker.database)
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.username !== "postgres" || url.password
    || url.pathname !== `/${marker.database}` || url.port !== String(marker.port) || marker.port === 5432
    || url.search !== "?schema=public&connection_limit=5" || url.hash
    || realpathSync(pid[1]!) !== marker.data || pid[3] !== String(marker.port)) throw Error("Owned identity fixture required");
  return true;
}
const admitted = fixtureAdmission();
const historicalRunGuards = admitted && JSON.parse(readFileSync(join(process.env.VAETTIR_IDENTITY_POSTGRES_FIXTURE!, "owner.json"), "utf8")).migrationMode === "historical-chain";
function afterSubjectRead(client: PrismaClient, reached: () => Promise<void>): PrismaClient {
  return { $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>, options: { isolationLevel: Prisma.TransactionIsolationLevel }) =>
    client.$transaction(tx => work(new Proxy(tx, { get(target, property) {
      if (property === "identityDirectorySubject") return new Proxy(tx.identityDirectorySubject, { get(delegate, operation) {
        if (operation === "findUnique") return async (args: Prisma.IdentityDirectorySubjectFindUniqueArgs) => {
          const value = await tx.identityDirectorySubject.findUnique(args); await reached(); return value;
        };
        return Reflect.get(delegate, operation);
      } });
      return Reflect.get(target, property);
    } })), options) } as unknown as PrismaClient;
}
describe.skipIf(!admitted)("directory journal on owned PostgreSQL", () => {
  const db = new ConstraintCheckedPrismaClient();
  const second = new ConstraintCheckedPrismaClient();
  let tierId: string;
  beforeAll(async () => {
    const version = await db.$queryRaw<{ server_version_num: string }[]>`SHOW server_version_num`;
    expect(Number(version[0]!.server_version_num)).toBeGreaterThanOrEqual(170000);
    expect(Number(version[0]!.server_version_num)).toBeLessThan(180000);
    const actual = await db.$queryRaw<{ database: string; port: number }[]>`SELECT current_database() AS database, inet_server_port() AS port`;
    const url = new URL(process.env.DATABASE_URL!);
    expect(actual).toEqual([{ database: url.pathname.slice(1), port: Number(url.port) }]);
    const tier = await db.planTier.create({ data: { key: randomUUID(), name: "Synthetic identity fixture", sortOrder: 0, minFullSeats: 0 } });
    tierId = tier.id;
  });
  afterAll(async () => { await db.$disconnect(); await second.$disconnect(); });

  async function fixture() {
    const key = randomUUID();
    const org = await db.organization.create({ data: { name: "Synthetic identity fixture", slug: key, planTierId: tierId } });
    const user = await db.user.create({ data: { clerkUserId: key, email: `${key}@example.invalid`,
      memberships: { create: { organizationId: org.id, role: "VIEWER", seatType: "READ_ONLY" } } } });
    const connection = await db.identityDirectoryConnection.create({ data: { organizationId: org.id,
      providerInstanceId: key, providerConnectionId: `connection-${key}`, providerDirectoryId: `directory-${key}`, enabled: true } });
    const subject = await db.identityDirectorySubject.create({ data: { organizationId: org.id, connectionId: connection.id,
      userId: user.id, clerkSubject: key, externalSubjectId: `subject-${key}`, enabled: true } });
    let now = Date.now();
    const store = createIdentityDirectoryStore(db, () => now);
    const target = { organizationId: org.id, subjectId: subject.id };
    const observation = { providerInstanceId: key, providerConnectionId: connection.providerConnectionId,
      providerDirectoryId: connection.providerDirectoryId, clerkSubject: key, externalSubjectId: subject.externalSubjectId,
      complete: true as const, active: true, externalGroupIds: ["synthetic-group-b", "synthetic-group-a"] };
    return { org, user, connection, subject, store, target, observation, advance: (ms: number) => { now += ms; } };
  }
  it("persists a source observation and receipt without changing native seats or roles", async () => {
    const f = await fixture(); const ticket = await f.store.reserve(f.target); await f.store.commit(ticket, f.observation);
    expect(await createIdentityDirectoryStore(second).readCurrent(f.target)).toMatchObject({ active: true, generation: 1,
      externalGroupIds: ["synthetic-group-a", "synthetic-group-b"] });
    expect(await second.identityDirectoryReceipt.findMany({ where: { subjectId: f.subject.id } })).toHaveLength(1);
    expect(await second.membership.findUnique({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } } }))
      .toMatchObject({ role: "VIEWER", seatType: "READ_ONLY" });
  });
  it("rolls back the subject update when the receipt violates a real SQL constraint", async () => {
    const f = await fixture(); const ticket = await f.store.reserve(f.target);
    const fault = { $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>, options: { isolationLevel: Prisma.TransactionIsolationLevel }) =>
      db.$transaction(tx => work(new Proxy(tx, { get(target, property) {
        if (property === "identityDirectoryReceipt") return { create: (args: Prisma.IdentityDirectoryReceiptCreateArgs) =>
          tx.identityDirectoryReceipt.create({ ...args, data: { ...args.data, groupCount: -1 } }) };
        return Reflect.get(target, property);
      } })), options) } as unknown as PrismaClient;
    await expect(createIdentityDirectoryStore(fault).commit(ticket, f.observation)).rejects.toThrow();
    expect(await second.identityDirectorySubject.findUnique({ where: { id: f.subject.id } })).toMatchObject({
      appliedGeneration: 0, active: false, externalGroupIds: [], observedAt: null, expiresAt: null,
    });
    expect(await second.identityDirectoryReceipt.count({ where: { subjectId: f.subject.id } })).toBe(0);
  });
  it("allows one concurrent commit and rejects its replay across separate connections", async () => {
    const f = await fixture(); const ticket = await f.store.reserve(f.target);
    let arrived = 0; let release = () => {};
    const hold = new Promise<void>(done => { release = done; });
    // Both transactions read the same generation before either can update it.
    const reached = async () => { if (++arrived === 2) release(); await hold; };
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; release(); }, 2000);
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        createIdentityDirectoryStore(afterSubjectRead(db, reached)).commit(ticket, f.observation),
        createIdentityDirectoryStore(afterSubjectRead(second, reached)).commit(ticket, f.observation),
      ]);
    } finally { clearTimeout(timeout); release(); }
    expect(timedOut).toBe(false);
    expect(arrived).toBe(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(DirectoryObservationConflict);
    expect(await db.identityDirectoryReceipt.count({ where: { subjectId: f.subject.id } })).toBe(1);
  });
  it("rejects an older fetch after a newer revocation and permits a freshly observed reactivation", async () => {
    const f = await fixture(); const old = await f.store.reserve(f.target); const latest = await f.store.reserve(f.target);
    await f.store.commit(latest, { ...f.observation, active: false });
    await expect(f.store.commit(old, f.observation)).rejects.toBeInstanceOf(DirectoryObservationConflict);
    expect(await f.store.readCurrent(f.target)).toMatchObject({ active: false, externalGroupIds: [] });
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    expect(await f.store.readCurrent(f.target)).toMatchObject({ active: true, generation: 3 });
  });
  it("invalidates observations and in-flight work when configuration changes", async () => {
    const f = await fixture(); await f.store.commit(await f.store.reserve(f.target), f.observation);
    const ticket = await f.store.reserve(f.target);
    await second.identityDirectoryConnection.update({ where: { id: f.connection.id }, data: { revision: { increment: 1 } } });
    expect(await f.store.readCurrent(f.target)).toBeNull();
    await expect(f.store.commit(ticket, f.observation)).rejects.toBeInstanceOf(DirectoryObservationConflict);
  });
  it("denies old evidence when a configuration change races a paused commit", async () => {
    const f = await fixture(); const ticket = await f.store.reserve(f.target);
    let notifyRead = () => {}; let release = () => {};
    const loaded = new Promise<void>(done => { notifyRead = done; });
    const hold = new Promise<void>(done => { release = done; });
    const pending = createIdentityDirectoryStore(afterSubjectRead(db, async () => { notifyRead(); await hold; }))
      .commit(ticket, f.observation).then(() => "committed", error => {
        expect(error).toBeInstanceOf(DirectoryObservationConflict); return "conflict";
      });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; release(); }, 2000);
    try {
      await loaded;
      await second.identityDirectoryConnection.update({ where: { id: f.connection.id }, data: { revision: { increment: 1 } } });
    } finally { clearTimeout(timeout); release(); }
    await pending;
    expect(timedOut).toBe(false);
    // A serializable ordering may place the journal commit before the config
    // change, but current evaluation must never admit that old revision.
    expect(await createIdentityDirectoryStore(second).readCurrent(f.target)).toBeNull();
  });
  it("rejects actual native subject rebinding without altering manual membership", async () => {
    const f = await fixture(); const ticket = await f.store.reserve(f.target);
    await second.user.update({ where: { id: f.user.id }, data: { clerkUserId: randomUUID() } });
    await expect(f.store.commit(ticket, f.observation)).rejects.toBeInstanceOf(DirectoryObservationUnavailable);
    expect(await db.membership.count({ where: { organizationId: f.org.id, userId: f.user.id } })).toBe(1);
  });
  it("does not keep evidence alive when a newer fetch is reserved", async () => {
    const f = await fixture(); await f.store.commit(await f.store.reserve(f.target), f.observation);
    f.advance(299000); await f.store.reserve(f.target); f.advance(1000);
    expect(await f.store.readCurrent(f.target)).toBeNull();
  });
  it("enforces tenant foreign keys and global provider-directory uniqueness", async () => {
    const a = await fixture(); const b = await fixture();
    await expect(db.identityDirectorySubject.create({ data: { organizationId: b.org.id, connectionId: a.connection.id,
      userId: b.user.id, clerkSubject: b.user.clerkUserId, externalSubjectId: "cross-tenant" } })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.identityDirectorySubject.create({ data: { organizationId: a.org.id, connectionId: a.connection.id,
      userId: b.user.id, clerkSubject: b.user.clerkUserId, externalSubjectId: "cross-membership" } })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.identityDirectoryConnection.create({ data: { organizationId: b.org.id, providerInstanceId: a.connection.providerInstanceId,
      providerConnectionId: "other", providerDirectoryId: a.connection.providerDirectoryId } })).rejects.toMatchObject({ code: "P2002" });
  });
  it("withdraws directory access on native offboarding while retaining its receipts", async () => {
    const f = await fixture();
    const ticket=await f.store.reserve(f.target);await f.store.commit(ticket,f.observation);
    await db.membership.delete({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } } });
    expect(await db.identityDirectorySubject.findUnique({where:{id:f.subject.id}})).toMatchObject({nativeMembershipId:null,enabled:false,active:false,revision:2});
    expect(await db.identityDirectoryReceipt.count({where:{subjectId:f.subject.id}})).toBe(1);
    await expect(f.store.readCurrent(f.target)).rejects.toBeInstanceOf(DirectoryObservationUnavailable);
    await db.membership.create({data:{organizationId:f.org.id,userId:f.user.id,role:"VIEWER",seatType:"READ_ONLY"}});
    await expect(f.store.reserve(f.target)).rejects.toBeInstanceOf(DirectoryObservationUnavailable);
  });
  it("reconciles enabled directory group removal with SSO disabled, without changing native seats or roles", async () => {
    const f=await fixture();
    const clerkOrganizationId=`org_${randomUUID()}`;
    await db.identityProviderBinding.create({data:{organizationId:f.org.id,clerkOrganizationId,setupEnabled:true}});
    const nativeBefore=await db.membership.findMany({where:{organizationId:f.org.id}});
    let groups=[{id:"mapped_group"}];
    const request=(async(url:string|URL|Request)=>new Response(JSON.stringify(String(url).includes("/users/")?{
      object:"user",id:f.user.clerkUserId,banned:false,locked:false,deprovisioned:false,directories:[{
        id:f.subject.externalSubjectId,directory_id:f.connection.providerDirectoryId,enterprise_connection_id:f.connection.providerConnectionId,directory_enabled:true,groups,
      }],
    }:{object:"directory",id:f.connection.providerDirectoryId,enterprise_connection_id:f.connection.providerConnectionId,enabled:true,paused:false,updated_at:1}),{status:200})) as typeof fetch;
    const provider={enterpriseConnections:{getEnterpriseConnection:async()=>({active:false,organizationId:clerkOrganizationId})}} as unknown as ClerkClient;
    const options={instanceId:f.connection.providerInstanceId,secretKey:"sk_test_SYNTHETIC",provider,fetch:request};
    expect(await reconcileIdentityDirectory(db,f.connection.id,options)).toEqual({synced:1,failed:0});
    expect((await createIdentityDirectoryStore(db).readCurrent(f.target))?.externalGroupIds).toEqual(["mapped_group"]);
    groups=[];
    expect(await reconcileIdentityDirectory(db,f.connection.id,options)).toEqual({synced:1,failed:0});
    expect((await createIdentityDirectoryStore(db).readCurrent(f.target))?.externalGroupIds).toEqual([]);
    expect(await db.identityDirectoryReceipt.count({where:{subjectId:f.subject.id}})).toBe(2);
    expect(await db.membership.findMany({where:{organizationId:f.org.id}})).toEqual(nativeBefore);
  });
  it("rejects a foreign provider organization before fetching or extending source evidence", async()=>{
    const f=await fixture();await db.identityProviderBinding.create({data:{organizationId:f.org.id,clerkOrganizationId:`org_expected_${randomUUID()}`,setupEnabled:true}});
    const ticket=await f.store.reserve(f.target);await f.store.commit(ticket,f.observation);
    const before=await db.identityDirectorySubject.findUniqueOrThrow({where:{id:f.subject.id}});
    let requests=0;
    const provider={enterpriseConnections:{getEnterpriseConnection:async()=>({active:true,organizationId:"org_foreign"})}} as unknown as ClerkClient;
    await expect(reconcileIdentityDirectory(db,f.connection.id,{instanceId:f.connection.providerInstanceId,secretKey:"sk_test_SYNTHETIC",provider,fetch:async()=>{requests++;throw Error("Unexpected request");}})).rejects.toThrow("Directory sync unavailable");
    expect(requests).toBe(0);
    expect(await db.identityDirectorySubject.findUniqueOrThrow({where:{id:f.subject.id}})).toEqual(before);
  });

  async function localRulesFixture() {
    const f = await fixture(); const key = randomUUID();
    const admin = await db.user.create({ data: { clerkUserId: key, email: `${key}@example.invalid`, memberships: { create: { organizationId: f.org.id, role: "ADMIN", seatType: "FULL" } } } });
    await db.membership.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } }, data: { seatType: "FULL" } });
    const project = await db.project.create({ data: { organizationId: f.org.id, name: "Scoped plan fixture", slug: key } });
    const configuration = { schemaVersion: 1, roles: [{ id: "author", name: "Plan author", permissions: ["plans.write"] }],
      groups: [{ id: "authors", name: "Authors", userIds: [f.user.id], roleIds: ["author"], scope: { kind: "projects", projectIds: [project.id] } }] };
    await db.identityAccessDraft.create({ data: { organizationId: f.org.id, configuration } });
    const administrator = { userId: admin.id, clerkSubject: admin.clerkUserId, workspaceOrganizationId: f.org.id };
    const actor = { userId: f.user.id, clerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id };
    const caller = async () => testPlansRouter.createCaller({ prisma: db, user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context);
    return { ...f, project, configuration, administrator, actor, caller };
  }
  it("binds a confirmed provider request without persisting transport fields or changing native access", async () => {
    const f = await localRulesFixture();
    const input = { organizationId: f.org.id, clerkOrganizationId: `org_${randomUUID()}`, confirmed: true as const };
    const provider = { users: { getOrganizationMembershipList: async () => ({ totalCount: 1, data: [{
      publicUserData: { userId: f.administrator.clerkSubject }, permissions: ["org:sys_entconns:manage"],
      organization: { id: input.clerkOrganizationId, name: "Synthetic identity organization" },
    }] }) } } as unknown as ClerkClient;
    const members = await db.membership.findMany({ where: { organizationId: f.org.id } });
    expect(await bindIdentityProvider(db, f.administrator, input, provider)).toEqual({ revision: 1 });
    expect(await bindIdentityProvider(db, f.administrator, input, provider)).toEqual({ revision: 1 });
    expect(await db.identityProviderBinding.findUnique({ where: { organizationId: f.org.id } }))
      .toMatchObject({ clerkOrganizationId: input.clerkOrganizationId, setupEnabled: true, revision: 1 });
    expect(await db.membership.findMany({ where: { organizationId: f.org.id } })).toEqual(members);
    expect(await db.identityDirectoryConnection.count({ where: { organizationId: f.org.id } })).toBe(1);
  });
  async function reviewedRepositoryFixture() {
    const f = await localRulesFixture();
    const configuration = { ...f.configuration, roles: [{ id: "author", name: "Repository attachment", permissions: ["integrations.manage"] }] };
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { configuration } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const catalog = [{ id: "repo", name: "Synthetic reviewed repository", url: "https://gitlab.example.invalid/team/repo", defaultBranch: "main" }];
    const row = await db.repositoryConnection.create({ data: { organizationId: f.org.id, projectId: f.project.id, actorId: f.user.id,
      provider: "gitlab", origin: "https://gitlab.example.invalid", stateHash: randomUUID(), status: "VERIFIED",
      encryptedToken: { synthetic: "no-real-token" }, encryptedVerifier: { accessMethod: "gitlab-token/v1", requestHash: "a".repeat(64) },
      tokenExpiresAt: new Date(Date.now() + 3600000), authorizationExpiresAt: new Date(Date.now() + 3600000), verifiedAt: new Date(), catalog, catalogAt: new Date() } });
    const ctx = { prisma: db, user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context;
    return { ...f, row, ctx, configuration, caller: repositoryConnectionsRouter.createCaller(ctx) };
  }
  it("counts directory history in explicit workspace erasure and preserves another workspace",async()=>{
    const f=await localRulesFixture(),other=await localRulesFixture();
    await publishIdentityDraft(db,f.administrator,{organizationId:f.org.id,expectedDraftRevision:1,expectedPolicyRevision:0});
    await db.identityProviderBinding.create({data:{organizationId:f.org.id,clerkOrganizationId:`org_${randomUUID()}`,setupEnabled:true}});
    await f.store.commit(await f.store.reserve(f.target),f.observation);
    const preview=await previewOrgHardDelete(db,f.org.id);
    expect(preview.rowCounts).toMatchObject({IdentityDirectoryReceipt:1,IdentityDirectorySubject:1,IdentityDirectoryConnection:1,IdentityProviderBinding:1,IdentityAccessPolicy:1,IdentityAccessDraft:1});
    const result=await hardDeleteOrganization(db,f.org.id,f.administrator.userId,"Owned synthetic directory erasure verification");
    expect(result.rowCounts).toMatchObject({IdentityDirectoryReceipt:1,IdentityDirectorySubject:1,IdentityDirectoryConnection:1,IdentityProviderBinding:1,IdentityAccessPolicy:1,IdentityAccessDraft:1});
    expect(await db.organization.findUnique({where:{id:f.org.id}})).toBeNull();
    expect(await db.identityDirectorySubject.findUnique({where:{id:other.subject.id}})).not.toBeNull();
  });
  it("enables only reviewed tenant groups, published roles and project scopes with revision protection",async()=>{
    const f=await localRulesFixture(),clerkOrganizationId=`org_${randomUUID()}`;
    await publishIdentityDraft(db,f.administrator,{organizationId:f.org.id,expectedDraftRevision:1,expectedPolicyRevision:0});
    await db.identityProviderBinding.create({data:{organizationId:f.org.id,clerkOrganizationId,setupEnabled:true}});
    await db.identityDirectoryConnection.update({where:{id:f.connection.id},data:{enabled:false}});
    const provider={organizations:{getOrganizationMembershipList:async()=>({totalCount:1,data:[{organization:{id:clerkOrganizationId},publicUserData:{userId:f.administrator.clerkSubject},permissions:["org:sys_entconns:manage"]}]})},enterpriseConnections:{getEnterpriseConnectionList:async()=>({totalCount:1,data:[{id:f.connection.providerConnectionId,organizationId:clerkOrganizationId,active:false,name:"Synthetic Google",provider:"saml_google"}]})}} as unknown as ClerkClient;
    const previousFetch=globalThis.fetch,previousKey=process.env.CLERK_SECRET_KEY,previousGate=process.env.VAETTIR_IDENTITY_LOCAL_RULES_ORGANIZATIONS;
    process.env.CLERK_SECRET_KEY="sk_test_SYNTHETIC";process.env.VAETTIR_IDENTITY_LOCAL_RULES_ORGANIZATIONS=f.org.id;
    globalThis.fetch=async(url)=>new Response(JSON.stringify(String(url).includes("/groups?")?{data:[{object:"directory_group",id:"mapped_group",display_name:"Reviewers",updated_at:1}],cursor:{has_next_page:false}}:String(url).includes("/directories?")?{data:[{id:f.connection.providerDirectoryId,enterprise_connection_id:f.connection.providerConnectionId,name:"Synthetic directory",enabled:true,paused:false}],total_count:1}:{object:"directory",id:f.connection.providerDirectoryId,enterprise_connection_id:f.connection.providerConnectionId,enabled:true,paused:false,updated_at:1}),{status:200});
    const input={organizationId:f.org.id,connectionId:f.connection.id,expectedRevision:1,mappings:[{externalGroupId:"mapped_group",roleId:"author",scope:{kind:"projects",projectIds:[f.project.id]}}]};
    try{
      await expect(activateIdentityDirectory(db,f.actor,input,provider)).rejects.toMatchObject({code:"FORBIDDEN"});
      await expect(activateIdentityDirectory(db,f.administrator,{...input,mappings:[{...input.mappings[0],scope:{kind:"projects",projectIds:["foreign_project"]}}]},provider)).rejects.toMatchObject({code:"PRECONDITION_FAILED"});
      expect((await db.identityDirectoryConnection.findUniqueOrThrow({where:{id:f.connection.id}})).enabled).toBe(false);
      expect(await activateIdentityDirectory(db,f.administrator,input,provider)).toEqual({revision:2});
      await expect(activateIdentityDirectory(db,f.administrator,input,provider)).rejects.toMatchObject({code:"CONFLICT"});
      expect(await db.identityDirectoryReceipt.count({where:{subjectId:f.subject.id}})).toBe(0);
      const update={organizationId:f.org.id,connectionId:f.connection.id,expectedRevision:2,change:{kind:"mappings" as const,mappings:input.mappings}};
      await expect(updateDirectorySettings(db,f.administrator,update,[])).rejects.toMatchObject({code:"PRECONDITION_FAILED"});
      expect(await updateDirectorySettings(db,f.administrator,update,["mapped_group"])).toEqual({revision:3});
      expect(await db.identityDirectoryReceipt.count({where:{subjectId:f.subject.id}})).toBe(0);
      await db.identityProviderBinding.update({where:{organizationId:f.org.id},data:{setupEnabled:false,revision:{increment:1}}});
      expect(await db.identityDirectoryConnection.findUniqueOrThrow({where:{id:f.connection.id}})).toMatchObject({enabled:false,revision:4});
    }finally{globalThis.fetch=previousFetch;if(previousKey===undefined)delete process.env.CLERK_SECRET_KEY;else process.env.CLERK_SECRET_KEY=previousKey;if(previousGate===undefined)delete process.env.VAETTIR_IDENTITY_LOCAL_RULES_ORGANIZATIONS;else process.env.VAETTIR_IDENTITY_LOCAL_RULES_ORGANIZATIONS=previousGate;}
  });
  it("reviewed repository projection uses actual SQL isolation, private fields and current action revocation", async () => {
    const f = await reviewedRepositoryFixture();
    // Other actors' cached metadata is not part of this projection.
    await db.repositoryConnection.create({ data: { ...f.row, id: undefined, actorId: f.administrator.userId, stateHash: randomUUID(), catalog: [{ id: "other", name: "Not for this actor", url: "https://example.invalid/other", defaultBranch: null }] } });
    const result = await f.caller.reviewedCatalogue({ projectId: f.project.id });
    expect(result.connections).toHaveLength(1); expect(result.connections[0]!.id).toBe(f.row.id);
    expect(JSON.stringify(result)).not.toMatch(/no-real-token|encrypted|requestHash|Not for this actor/);
    const input = { id: f.row.id, repositoryIds: ["repo"], approved: true as const, catalogVersion: result.connections[0]!.catalogVersion };
    expect(await f.caller.connectSelected(input)).toEqual({ connected: 1 });
    const before = await db.repositoryConnection.findUniqueOrThrow({ where: { id: f.row.id } });
    expect(before.catalogAt).toEqual(f.row.catalogAt); expect(before.tokenExpiresAt).toEqual(f.row.tokenExpiresAt);
    for (const patch of [{ tokenExpiresAt: new Date(Date.now() + 10000) }, { catalogAt: new Date(0) }, { encryptedToken: Prisma.JsonNull },
      { encryptedVerifier: { accessMethod: "unknown-method" } }]) {
      await db.repositoryConnection.update({ where: { id: f.row.id }, data: patch });
      expect((await f.caller.reviewedCatalogue({ projectId: f.project.id })).connections).toEqual([]);
      await db.repositoryConnection.update({ where: { id: f.row.id }, data: { tokenExpiresAt: f.row.tokenExpiresAt, catalogAt: f.row.catalogAt,
        encryptedToken: f.row.encryptedToken!, encryptedVerifier: f.row.encryptedVerifier! } });
    }
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...f.configuration, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    await expect(f.caller.reviewedCatalogue({ projectId: f.project.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.caller.connectSelected(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.projectRepository.count({ where: { projectId: f.project.id } })).toBe(1);
  });
  it("reviewed repository GitLab marker admission matches strict attachment semantics in real SQL", async () => {
    const f = await reviewedRepositoryFixture();
    const config = await db.repositoryProviderConfiguration.create({ data: { organizationId: f.org.id, provider: "gitlab",
      origin: f.row.origin, clientId: "synthetic-no-provider", encryptedSecret: { synthetic: "not-a-secret" }, createdById: f.administrator.userId } });
    const baseline = await f.caller.reviewedCatalogue({ projectId: f.project.id });
    const input = { id: f.row.id, repositoryIds: ["repo"], approved: true as const, catalogVersion: baseline.connections[0]!.catalogVersion };
    const marker = { accessMethod: "gitlab-token/v1", requestHash: "a".repeat(64) };
    const malformed = [
      { ...marker, extra: "must-not-be-admitted" }, { ...marker, extra: null }, { ...marker, extra: { nested: true } },
      { ...marker, requestHash: "a".repeat(63) }, { ...marker, requestHash: "A".repeat(64) }, { ...marker, requestHash: 123 },
      { ...marker, requestHash: null }, { accessMethod: marker.accessMethod }, { ...marker, accessMethod: "unknown" }, { ...marker, accessMethod: null },
    ];
    for (const encryptedVerifier of malformed) {
      for (const configurationId of [null, config.id]) {
        await db.repositoryConnection.update({ where: { id: f.row.id }, data: { encryptedVerifier, configurationId } });
        // Prove the existing write handler denies first, then require read parity.
        await expect(f.caller.connectSelected(input)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect((await f.caller.reviewedCatalogue({ projectId: f.project.id })).connections).toEqual([]);
        expect(await db.projectRepository.count({ where: { projectId: f.project.id } })).toBe(0);
      }
    }
    for (const encryptedVerifier of [Prisma.JsonNull, Prisma.DbNull, [], [marker], "gitlab-token/v1", {}]) {
      await db.repositoryConnection.update({ where: { id: f.row.id }, data: { encryptedVerifier, configurationId: null } });
      expect((await f.caller.reviewedCatalogue({ projectId: f.project.id })).connections).toEqual([]);
      await expect(f.caller.connectSelected(input)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    }
    // A token marker may not masquerade as an OAuth configuration.
    await db.repositoryConnection.update({ where: { id: f.row.id }, data: { encryptedVerifier: marker, configurationId: config.id } });
    expect((await f.caller.reviewedCatalogue({ projectId: f.project.id })).connections).toEqual([]);
    await expect(f.caller.connectSelected(input)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    for (const valid of [
      { encryptedVerifier: marker, configurationId: null },
      { encryptedVerifier: Prisma.DbNull, configurationId: config.id },
      { encryptedVerifier: { ciphertext: "synthetic", iv: "synthetic", authTag: "synthetic" }, configurationId: config.id },
    ]) {
      await db.repositoryConnection.update({ where: { id: f.row.id }, data: valid });
      const result = await f.caller.reviewedCatalogue({ projectId: f.project.id });
      expect(result.connections).toHaveLength(1); expect(result.connections[0]!.catalogVersion).toBe(input.catalogVersion);
      expect(JSON.stringify(result)).not.toMatch(/encrypted|requestHash|ciphertext|not-a-secret|no-real-token/);
      expect(await f.caller.connectSelected(input)).toEqual({ connected: 1 });
      expect(await db.projectRepository.count({ where: { projectId: f.project.id } })).toBe(1);
    }
    const after = await db.repositoryConnection.findUniqueOrThrow({ where: { id: f.row.id } });
    expect(after.catalogAt).toEqual(f.row.catalogAt); expect(after.tokenExpiresAt).toEqual(f.row.tokenExpiresAt);
  });
  it("reviewed repository projection retains a SQL lock against concurrent connection rebinding", async () => {
    const f = await reviewedRepositoryFixture();
    let release!: () => void, reached!: () => void;
    const hold = new Promise<void>(done => { release = done; }), locked = new Promise<void>(done => { reached = done; });
    const proxy = new Proxy(db, { get(target, property) {
      if (property === "$transaction") return <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(tx => work(new Proxy(tx, { get(transaction, operation) {
        if (operation === "$queryRaw") return async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const result = await tx.$queryRaw(parts, ...values);
          if (parts.join("?").includes('AS "credentialAvailable"')) { reached(); await hold; }
          return result;
        };
        return Reflect.get(transaction, operation);
      } })));
      return Reflect.get(target, property);
    } });
    const pending = repositoryConnectionsRouter.createCaller({ ...f.ctx, prisma: proxy }).reviewedCatalogue({ projectId: f.project.id });
    const timeout = setTimeout(() => { reached(); release(); }, 3000);
    try {
      await locked;
      await expect(second.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '150ms'`;
        await tx.repositoryConnection.update({ where: { id: f.row.id }, data: { actorId: f.administrator.userId } });
      })).rejects.toThrow();
    } finally { clearTimeout(timeout); release(); }
    expect((await pending).connections[0]!.id).toBe(f.row.id);
    await second.repositoryConnection.update({ where: { id: f.row.id }, data: { actorId: f.administrator.userId } });
    expect((await f.caller.reviewedCatalogue({ projectId: f.project.id })).connections).toEqual([]);
  });
  it("publishes scoped rules, creates a real plan, then revokes the custom action without altering native role/seat", async () => {
    const f = await localRulesFixture();
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Before publication" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const created = await (await f.caller()).create({ projectId: f.project.id, name: "Scoped custom plan" });
    expect(await second.testPlan.findUnique({ where: { id: created.id } })).toMatchObject({ name: "Scoped custom plan", createdById: f.user.id });
    expect(await second.auditLog.count({ where: { organizationId: f.org.id, entityType: "IdentityAccessPolicy" } })).toBe(1);
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...f.configuration, groups: [] } } });
    // Draft changes alone do not change published access.
    expect((await readPublishedLocalAccess(second, f.actor, f.org.id, f.project.id)).permissions).toEqual(["plans.write"]);
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "After revocation" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await second.membership.findUnique({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } } })).toMatchObject({ role: "VIEWER", seatType: "FULL" });
    expect(await second.testPlan.count({ where: { projectId: f.project.id } })).toBe(1);
  });
  it("honors scoped roles throughout governed plan editing and denies receipt replay after revocation", async () => {
    const f = await localRulesFixture();
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const plan = await (await f.caller()).create({ projectId: f.project.id, name: "Original plan" });
    const caller = testPlanGovernanceRouter.createCaller({ prisma: db,
      user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context);
    const scope = { projectId: f.project.id, testPlanId: plan.id, originalOrganizationId: f.org.id, expectedClerkActorId: f.user.clerkUserId };
    const preview = await caller.preview(scope);
    expect(preview.canEdit).toBe(true);
    const edit = { ...scope, requestId: randomUUID(), expectedPlanRevision: preview.planRevision, reason: "Synthetic permission verification", confirmed: true as const, name: "Reviewed scoped plan" };
    const saved = await caller.editPlanHeader(edit);
    expect(saved.replayed).toBe(false);
    expect((await caller.editPlanHeader(edit)).replayed).toBe(true);
    await expect(caller.editPlanHeader({ ...edit, requestId: randomUUID(), name: "Stale edit" })).rejects.toMatchObject({ code: "CONFLICT" });
    const changed = await caller.setPlanStatus({ ...scope, requestId: randomUUID(), expectedPlanRevision: saved.afterRevision,
      reason: "Synthetic status verification", confirmed: true, expectedStatus: "DRAFT", status: "ACTIVE", intent: "CHANGE" });
    expect(changed.operation).toBe("SET_PLAN_STATUS");
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...f.configuration, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    expect((await caller.preview(scope)).canEdit).toBe(false);
    await expect(caller.editPlanHeader(edit)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await second.testPlan.findUnique({ where: { id: plan.id } })).toMatchObject({ name: "Reviewed scoped plan", status: "ACTIVE" });
  });
  it("rolls back publication when its audit fails a real foreign-key constraint", async () => {
    const f = await localRulesFixture();
    const fault = { $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>, options: { isolationLevel: Prisma.TransactionIsolationLevel }) =>
      db.$transaction(tx => work(new Proxy(tx, { get(target, property) {
        if (property === "auditLog") return { create: (args: Prisma.AuditLogCreateArgs) => tx.auditLog.create({ data: { ...args.data, actorId: "missing-synthetic-actor" } as Prisma.AuditLogUncheckedCreateInput }) };
        return Reflect.get(target, property);
      } })), options) } as unknown as PrismaClient;
    await expect(publishIdentityDraft(fault, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 })).rejects.toMatchObject({ code: "P2003" });
    expect(await second.identityAccessPolicy.findUnique({ where: { organizationId: f.org.id } })).toBeNull();
    expect(await second.auditLog.count({ where: { organizationId: f.org.id, entityType: "IdentityAccessPolicy" } })).toBe(0);
  });
  it("maps observed groups to scoped actions, invalidates old evidence and preserves independent local grants", async () => {
    const f = await localRulesFixture();
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    const mappings = [{ externalGroupId: "synthetic-group-a", roleId: "author", scope: { kind: "projects" as const, projectIds: [f.project.id] } }];
    const update = (revision: number, change: Parameters<typeof updateDirectorySettings>[2]["change"]) => updateDirectorySettings(db, f.administrator,
      { organizationId: f.org.id, connectionId: f.connection.id, expectedRevision: revision, change });
    const old = await f.store.reserve(f.target);
    expect(await update(1, { kind: "mappings", mappings })).toEqual({ revision: 2 });
    await expect(f.store.commit(old, f.observation)).rejects.toBeInstanceOf(DirectoryObservationConflict);
    let access = await readPublishedIdentityAccess(second, f.actor, f.org.id, f.project.id);
    expect(access.directorySources).toEqual([]);
    expect(access.permissions).toEqual(["plans.write"]); // Independent local group remains.
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    access = await readPublishedIdentityAccess(second, f.actor, f.org.id, f.project.id);
    expect(access.directorySources).toEqual([{ connectionId: f.connection.id, externalGroupId: "synthetic-group-a", roleId: "author", permission: "plans.write" }]);
    const outside = await db.project.create({ data: { organizationId: f.org.id, name: "Outside directory scope", slug: randomUUID() } });
    expect((await readPublishedIdentityAccess(second, f.actor, f.org.id, outside.id)).permissions).toEqual([]);
    // Remove independent local contribution: the directory is now the only source.
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...f.configuration, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    await (await f.caller()).create({ projectId: f.project.id, name: "Directory-authored plan" });
    await f.store.commit(await f.store.reserve(f.target), { ...f.observation, externalGroupIds: [] });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Removed group denied" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    await (await f.caller()).create({ projectId: f.project.id, name: "Fresh reactivation plan" });
    await update(2, { kind: "disable" });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Disabled directory denied" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await second.membership.findUnique({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } } })).toMatchObject({ role: "VIEWER", seatType: "FULL" });
    expect(await second.auditLog.count({ where: { organizationId: f.org.id, entityType: "IdentityDirectoryConnection" } })).toBe(2);
    expect((await directorySettings(second, f.administrator, f.org.id))[0]).toMatchObject({ enabled: false, activeMembers: 0, revision: 3 });
  });
  it("rejects unavailable mapping references, non-admins, tenant mismatch and stale retries", async () => {
    const f = await localRulesFixture();
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    const input = { organizationId: f.org.id, connectionId: f.connection.id, expectedRevision: 1, change: { kind: "disable" as const } };
    await expect(updateDirectorySettings(db, f.actor, input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(updateDirectorySettings(db, { ...f.administrator, workspaceOrganizationId: "other" }, input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const mapping of [
      { externalGroupId: "not-observed", roleId: "author", scope: { kind: "workspace" as const } },
      { externalGroupId: "synthetic-group-a", roleId: "missing-role", scope: { kind: "workspace" as const } },
      { externalGroupId: "synthetic-group-a", roleId: "author", scope: { kind: "projects" as const, projectIds: ["other-tenant-project"] } },
    ]) await expect(updateDirectorySettings(db, f.administrator, { ...input, change: { kind: "mappings", mappings: [mapping] } })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const results = await Promise.allSettled([db, second].map(client => updateDirectorySettings(client, f.administrator, input)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    await expect(updateDirectorySettings(db, f.administrator, input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await second.auditLog.count({ where: { organizationId: f.org.id, entityType: "IdentityDirectoryConnection" } })).toBe(1);
  });
  it("rolls back a directory disable when the audit cannot commit", async () => {
    const f = await localRulesFixture();
    const fault = { $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>, options: { isolationLevel: Prisma.TransactionIsolationLevel }) =>
      db.$transaction(tx => work(new Proxy(tx, { get(target, property) {
        if (property === "auditLog") return { create: (args: Prisma.AuditLogCreateArgs) => tx.auditLog.create({ data: { ...args.data, actorId: "missing-synthetic-actor" } as Prisma.AuditLogUncheckedCreateInput }) };
        return Reflect.get(target, property);
      } })), options) } as unknown as PrismaClient;
    await expect(updateDirectorySettings(fault, f.administrator, { organizationId: f.org.id, connectionId: f.connection.id,
      expectedRevision: 1, change: { kind: "disable" } })).rejects.toMatchObject({ code: "P2003" });
    expect(await second.identityDirectoryConnection.findUnique({ where: { id: f.connection.id } })).toMatchObject({ revision: 1, enabled: true });
  });
  it("permits only scoped requirement CRUD and free architecture mapping, never AI processing, then revokes both", async () => {
    const f = await localRulesFixture();
    const config = { ...f.configuration, roles: [{ id: "author", name: "Design reviewer", permissions: ["requirements.write", "architecture.write"] }] };
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { configuration: config } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const context = { prisma: db, user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context;
    const requirements = requirementsRouter.createCaller(context);
    const created = await requirements.create({ projectId: f.project.id, title: "Synthetic requirement" });
    await requirements.update({ id: created.id, title: "Reviewed requirement" });
    expect(await second.requirement.findUnique({ where: { id: created.id } })).toMatchObject({ title: "Reviewed requirement" });
    const temporary = await requirements.create({ projectId: f.project.id, title: "Disposable synthetic requirement" });
    await requirements.delete({ id: temporary.id });
    expect(await second.requirement.findUnique({ where: { id: temporary.id } })).toBeNull();
    const testCase = await db.testCase.create({ data: { projectId: f.project.id, title: "Synthetic transfer", testType: "FUNCTIONAL", origin: "AUTHORED", given: [], when: [], then: [], steps: { create: { order: 0, action: "Transfer" } } } });
    const architecture = architectureRouter.createCaller(context);
    const input = { projectId: f.project.id, organizationId: f.org.id, fileName: "synthetic.puml", content: "@startuml\ncomponent API\ndatabase Store\nAPI --> Store\n@enduml" };
    const preview = await architecture.preview(input);
    expect(preview.canMap).toBe(true); expect(preview.canSpend).toBe(false);
    const mapping = { ...input, expectedScopeHash: preview.scopeHash, caseId: testCase.id, elementId: preview.document.elements[0]!.id, decision: "CONFIRMED" as const, requestId: randomUUID() };
    await architecture.decide(mapping); await architecture.decide(mapping);
    const reopened = await architecture.preview(input);
    expect(reopened.decisions).toHaveLength(1);
    expect(await second.auditLog.count({ where: { projectId: f.project.id, entityType: "ArchitectureDocument" } })).toBe(1);
    await expect(architecture.analyzeBatch({ ...input, expectedScopeHash: preview.scopeHash, batchIndex: 0, approvedMaximumCredits: 0, approveAiProcessing: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Wrong action denied" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...config, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    await expect(requirements.update({ id: created.id, title: "Denied edit" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(requirements.delete({ id: created.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(architecture.decide(mapping)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await architecture.preview(input)).canMap).toBe(false);
    expect(await second.requirement.findUnique({ where: { id: created.id } })).toMatchObject({ title: "Reviewed requirement" });
  });
  it("scopes manual case creation and edits without promoting generic editor, import, AI or schema authority", async () => {
    const f = await localRulesFixture();
    const configuration = { ...f.configuration, roles: [{ id: "author", name: "Case author", permissions: ["cases.write"] }] };
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { configuration } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const context = { prisma: db, user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context;
    const cases = testCasesRouter.createCaller(context), fields = caseFieldsRouter.createCaller(context);
    expect((await fields.get({ projectId: f.project.id })).canEdit).toBe(false);
    const defaults = await fields.get({ projectId: f.project.id, authoringAction: "cases.write" });
    expect(defaults.canEdit).toBe(true); expect(defaults.canConfigure).toBe(false);
    const body = { title: "Synthetic scoped case", testType: "FUNCTIONAL", steps: [{ action: "Exercise the synthetic endpoint", expectedResult: "Synthetic result" }] };
    const administratorPlans = testPlansRouter.createCaller({ ...context,
      user: await db.user.findUniqueOrThrow({ where: { id: f.administrator.userId }, include: { memberships: true } }),
      authenticatedClerkSubject: f.administrator.clerkSubject });
    const plan = await administratorPlans.create({ projectId: f.project.id, name: "Independent plan" });
    await expect(cases.create({ ...body, projectId: f.project.id, testPlanId: plan.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const created = await cases.create({ ...body, projectId: f.project.id, customFields: {}, expectedFieldSchemaHash: defaults.expectedSchemaHash });
    const read = await cases.byId({ id: created.id });
    const metadata = await fields.get({ projectId: f.project.id, caseId: created.id, authoringAction: "cases.write" });
    const edit = { ...body, title: "Reviewed scoped case", id: created.id, expectedCaseRevision: read.caseRevision,
      expectedStepRevision: read.stepRevision, customFields: {}, expectedFieldSchemaHash: metadata.expectedSchemaHash, expectedCustomFieldRevision: metadata.expectedValueHash };
    await expect(cases.update({ ...edit, testPlanId: plan.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await cases.update(edit);
    expect(await second.testCase.findUnique({ where: { id: created.id } })).toMatchObject({ title: "Reviewed scoped case" });
    await expect(cases.importCsv({ projectId: f.project.id, csvText: "Title,Steps\nDenied,Denied" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fields.reviewSchema({ projectId: f.project.id, schema: defaults.schema })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Not a plan author" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...configuration, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    expect((await fields.get({ projectId: f.project.id, authoringAction: "cases.write" })).canEdit).toBe(false);
    await expect(cases.create({ ...body, projectId: f.project.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(cases.update(edit)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await second.testCase.count({ where: { projectId: f.project.id } })).toBe(1);
    expect(await second.membership.findUnique({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } } })).toMatchObject({ role: "VIEWER", seatType: "FULL" });
  });
  it("permits private report authoring without sharing authority and denies replay after revocation", async () => {
    const f = await localRulesFixture();
    const configuration = { ...f.configuration, roles: [{ id: "author", name: "Report author", permissions: ["reports.create"] }] };
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { configuration } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const context = { prisma: db, user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context;
    const reports = reportSnapshotsRouter.createCaller(context);
    const definition = { audience: "quality" as const, windowDays: 30 as const, sections: ["inventory" as const], summary: "Synthetic review", risks: "", nextActions: "" };
    const save = { projectId: f.project.id, requestId: randomUUID(), name: "Scoped private definition", definition };
    const saved = await reports.saveDefinition(save);
    const capture = { projectId: f.project.id, requestId: randomUUID(), title: "Scoped private capture", definition, definitionId: saved.id };
    const preview = await reports.preview(capture);
    expect(preview.payload.state).toBe("preview");
    expect((await reports.preview(capture)).id).toBe(preview.id);
    await expect(reports.approve({ projectId: f.project.id, previewId: preview.id, approveSharing: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...configuration, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    await expect(reports.saveDefinition(save)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(reports.preview(capture)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await reports.get({ projectId: f.project.id, id: preview.id })).payload.state).toBe("preview");
    expect(await second.projectReportSnapshot.count({ where: { projectId: f.project.id } })).toBe(1);
  });
  it.skipIf(!historicalRunGuards)("executes synthetic whole-case and step runs with only runs.execute, revoking writes and exact receipts without broad editor promotion", async () => {
    const f = await localRulesFixture();
    const configuration = { ...f.configuration, roles: [{ id: "author", name: "Run executor", permissions: ["runs.execute"] }] };
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { configuration } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const context = { prisma: db, user: await db.user.findUniqueOrThrow({ where: { id: f.user.id }, include: { memberships: true } }),
      authenticatedClerkSubject: f.user.clerkUserId, workspaceOrganizationId: f.org.id, staff: null } as Context;
    const adminContext = { ...context, user: await db.user.findUniqueOrThrow({ where: { id: f.administrator.userId }, include: { memberships: true } }), authenticatedClerkSubject: f.administrator.clerkSubject };
    const cases = testCasesRouter.createCaller(adminContext);
    const whole = await cases.create({ projectId: f.project.id, title: "Synthetic whole case", testType: "FUNCTIONAL", given: ["Fixture exists"], when: ["Check fixture"], then: ["Fixture responds"] });
    const step = await cases.create({ projectId: f.project.id, title: "Synthetic step case", testType: "FUNCTIONAL", steps: [{ action: "Check fixture", expectedResult: "Fixture responds" }] });
    await db.testCase.updateMany({ where: { id: { in: [whole.id, step.id] } }, data: { reviewStatus: "APPROVED" } });
    const starts = manualRunStartReviewedRouter.createCaller(context), results = manualCaseResultsRouter.createCaller(context),
      steps = manualStepExecutionReviewRouter.createCaller(context), runs = manualExecutionRouter.createCaller(context);
    const pins = { projectId: f.project.id, originalOrganizationId: f.org.id, expectedClerkActorId: f.user.clerkUserId, expectedNativeActorId: f.user.id };
    const reviewed = await starts.preview({ ...pins, requestId: randomUUID() });
    expect(reviewed.canStart).toBe(true);
    if (reviewed.profile.kind !== "SUPPORTED") throw Error("Synthetic empty profile must be supported");
    const startInput = (id: string) => ({ ...pins, mode: "START" as const, request: { projectId: f.project.id, testCaseIds: [id],
      originalOrganizationId: f.org.id, expectedClerkActorId: f.user.clerkUserId, expectedProfileHash: reviewed.profile.kind === "SUPPORTED" ? reviewed.profile.profileHash : "",
      executionContext: {}, idempotencyKey: randomUUID() } });
    const wholeStart = startInput(whole.id), stepStart = startInput(step.id);
    // Exercise the writer directly with the exact verified scope first so SQL
    // failures remain diagnostic in this owned synthetic fixture. The actual
    // transport below must recover only this same accepted body/key.
    await startManualRun(context as Context & { user: NonNullable<Context["user"]> }, wholeStart.request,
      { ...pins, mode: "REVIEWED_START", authenticatedClerkSubject: f.user.clerkUserId });
    const wholeRun = (await starts.start(wholeStart)).legacyAck.testRunId, stepRun = (await starts.start(stepStart)).legacyAck.testRunId;
    const wholeRef = { projectId: f.project.id, testRunId: wholeRun, testCaseId: whole.id,
      expectedScope: { projectId: f.project.id, organizationId: f.org.id, clerkActorId: f.user.clerkUserId }, expectedNativeActorId: f.user.id };
    const wholePreview = await results.previewReviewed({ ...wholeRef, readRequestId: randomUUID() });
    expect(wholePreview.canWrite).toBe(true);
    const wholeWrite = { ...wholeRef, mode: "EXACT" as const, expectedFrozenEvidenceHash: wholePreview.frozenEvidenceHash!,
      expectedRevisionId: wholePreview.currentRevisionId, expectedCurrentFingerprint: wholePreview.currentFingerprint!,
      status: "PASS" as const, note: null, observations: {}, correctionReason: null, idempotencyKey: randomUUID() };
    await results.recordReviewed(wholeWrite);
    const stepRef = { ...pins, testRunId: stepRun, testCaseId: step.id, stepIndex: 0 };
    const stepPreview = await steps.preview({ ...stepRef, readRequestId: randomUUID() });
    expect(stepPreview.canRecord).toBe(true);
    const stepWrite = { ...stepRef, expectedProcedureHash: stepPreview.procedureHash!, expectedCurrentFingerprint: stepPreview.currentFingerprint!,
      expectedRevisionId: stepPreview.current?.id ?? null, status: "PASS" as const, note: null, observations: { specimen: "", hardwareRevision: "", firmwareVersion: "", environment: "", measurements: [] },
      evidenceAttachmentIds: [], correctionReason: null, idempotencyKey: randomUUID(), confirmed: true as const };
    await steps.record(stepWrite);
    await expect(testCasesRouter.createCaller(context).create({ projectId: f.project.id, title: "Not an author", testType: "FUNCTIONAL", steps: [{ action: "No edit" }] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(manualExecutionRouter.createCaller({ ...context, authenticatedClerkSubject: undefined }).complete({ testRunId: wholeRun })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 2, configuration: { ...configuration, groups: [] } } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 2, expectedPolicyRevision: 1 });
    expect((await starts.access({ ...pins, requestId: randomUUID() })).canConfigure).toBe(false);
    await expect(starts.start(wholeStart)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(results.recordReviewed(wholeWrite)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(steps.record(stepWrite)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(runs.complete({ testRunId: wholeRun })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const retained = await db.manualCaseResultRevision.findFirstOrThrow({ where: { testRunId: wholeRun } });
    await expect(db.manualCaseResultRevision.create({ data: { ...retained, id: randomUUID(), idempotencyKey: randomUUID(),
      observations: retained.observations as Prisma.InputJsonValue, legacyPrior: Prisma.DbNull } })).rejects.toThrow(/current full human execution permission/i);
    expect((await db.testRun.findUniqueOrThrow({ where: { id: wholeRun } })).status).toBe("RUNNING");
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { revision: 3, configuration } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 3, expectedPolicyRevision: 2 });
    expect((await runs.complete({ testRunId: wholeRun })).status).toBe("PASSED");
    expect((await runs.complete({ testRunId: stepRun })).status).toBe("PASSED");
    expect(await second.membership.findUnique({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } } })).toMatchObject({ role: "VIEWER", seatType: "FULL" });
  });
  it.skipIf(!historicalRunGuards)("SQL run guard and application evaluator agree on source scope, lease, revision, subject, disablement and seat reduction", async () => {
    const f = await localRulesFixture();
    const configuration = { ...f.configuration, groups: [], roles: [{ id: "author", name: "Run executor", permissions: ["runs.execute"] }] };
    await db.identityAccessDraft.update({ where: { organizationId: f.org.id }, data: { configuration } });
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const allowed = async (projectId = f.project.id, subject = f.user.clerkUserId) => {
      const [row] = await db.$queryRaw<Array<{ allowed: boolean }>>`SELECT vaettir_identity_may_execute(${f.org.id},${projectId},${f.user.id},${subject}) AS allowed`;
      return row!.allowed;
    };
    expect(await allowed()).toBe(false);
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    await updateDirectorySettings(db, f.administrator, { organizationId: f.org.id, connectionId: f.connection.id, expectedRevision: 1,
      change: { kind: "mappings", mappings: [{ externalGroupId: "synthetic-group-a", roleId: "author", scope: { kind: "projects", projectIds: [f.project.id] } }] } });
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    expect(await allowed()).toBe(true);
    expect((await readPublishedIdentityAccess(db, f.actor, f.org.id, f.project.id)).permissions).toContain("runs.execute");
    const outside = await db.project.create({ data: { organizationId: f.org.id, name: "Unmapped synthetic project", slug: randomUUID() } });
    expect(await allowed(outside.id)).toBe(false); expect(await allowed(f.project.id, "different-subject")).toBe(false);
    await db.membership.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } }, data: { seatType: "READ_ONLY" } });
    expect(await allowed()).toBe(false);
    await db.membership.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } }, data: { seatType: "FULL" } });
    await db.identityDirectorySubject.update({ where: { id: f.subject.id }, data: { observedAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) } });
    expect(await allowed()).toBe(false);
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    await db.identityDirectorySubject.update({ where: { id: f.subject.id }, data: { revision: { increment: 1 } } });
    expect(await allowed()).toBe(false);
    await f.store.commit(await f.store.reserve(f.target), f.observation);
    expect(await allowed()).toBe(true);
    await updateDirectorySettings(db, f.administrator, { organizationId: f.org.id, connectionId: f.connection.id, expectedRevision: 2, change: { kind: "disable" } });
    expect(await allowed()).toBe(false);
    expect((await readPublishedIdentityAccess(db, f.actor, f.org.id, f.project.id)).permissions).not.toContain("runs.execute");
  });
  it("denies custom plan creation after a seat downgrade, subject rebind or scope mismatch", async () => {
    const f = await localRulesFixture();
    await publishIdentityDraft(db, f.administrator, { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 });
    const outside = await db.project.create({ data: { organizationId: f.org.id, name: "Outside scope", slug: randomUUID() } });
    await expect((await f.caller()).create({ projectId: outside.id, name: "Denied scope" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.membership.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } }, data: { seatType: "READ_ONLY" } });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Denied seat" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.membership.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.user.id } }, data: { seatType: "FULL" } });
    await db.user.update({ where: { id: f.user.id }, data: { clerkUserId: randomUUID() } });
    await expect((await f.caller()).create({ projectId: f.project.id, name: "Denied rebound" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.testPlan.count({ where: { projectId: { in: [f.project.id, outside.id] } } })).toBe(0);
  });
  it("competing policy publications cannot overwrite the winner from the same reviewed revision", async () => {
    const f = await localRulesFixture();
    const results = await Promise.allSettled([db, second].map(client => publishIdentityDraft(client, f.administrator,
      { organizationId: f.org.id, expectedDraftRevision: 1, expectedPolicyRevision: 0 })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await second.identityAccessPolicy.findUnique({ where: { organizationId: f.org.id } })).toMatchObject({ revision: 1 });
    expect(await second.auditLog.count({ where: { organizationId: f.org.id, entityType: "IdentityAccessPolicy" } })).toBe(1);
  });
});
