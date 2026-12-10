import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, type OrgRole, type SeatType } from "@vaettir/db";
import { repositoryConnectionsRouter } from "./routers/repositoryConnections.js";
import { GitlabOAuthRevocationPendingError, hashOAuthState, listGitlabRepositories, revokeGitlabAuthorization, verifyGitlabAuthorization } from "./services/gitlabRepositoryOAuth.js";
import { GithubOAuthRevocationPendingError, listGithubRepositories, revokeGithubAuthorization, verifyGithubAuthorization } from "./services/githubRepositoryOAuth.js";
import { decryptToken, type EncryptedToken } from "./services/tokenEncryption.js";
import {verifyBitbucketAuthorization,listBitbucketRepositories} from "./services/bitbucketRepositoryConnection.js";
import {listAzureRepositories} from "./services/azureRepositoryConnection.js";
import {signalRoutingRouter} from "./routers/signalRouting.js";
vi.mock("./services/bitbucketRepositoryConnection.js",async original=>({...await original<typeof import("./services/bitbucketRepositoryConnection.js")>(),verifyBitbucketAuthorization:vi.fn(),listBitbucketRepositories:vi.fn()}));
vi.mock("./services/azureRepositoryConnection.js",async original=>({...await original<typeof import("./services/azureRepositoryConnection.js")>(),listAzureRepositories:vi.fn()}));

vi.mock("./services/gitlabRepositoryOAuth.js", async importOriginal => ({
  ...await importOriginal<typeof import("./services/gitlabRepositoryOAuth.js")>(),
  verifyGitlabAuthorization: vi.fn(),
  listGitlabRepositories: vi.fn(),
  revokeGitlabAuthorization: vi.fn(),
}));
vi.mock("./services/githubRepositoryOAuth.js", async importOriginal => ({
  ...await importOriginal<typeof import("./services/githubRepositoryOAuth.js")>(),
  verifyGithubAuthorization: vi.fn(),
  listGithubRepositories: vi.fn(),
  revokeGithubAuthorization: vi.fn(),
}));

const databaseUrl = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const isolated = databaseUrl && ["localhost", "127.0.0.1"].includes(databaseUrl.hostname)
  && /test/i.test(databaseUrl.pathname) && !databaseUrl.searchParams.has("host");
const origin = "https://gitlab.synthetic.example";
const clientSecret = "synthetic-client-secret-not-live";
const accessToken = "synthetic-access-token-not-live";
const repositories = [{ id: "101", name: "synthetic/service", url: `${origin}/synthetic/service`, defaultBranch: "main" }];

describe.skipIf(!isolated)("repository authorization and reviewed selection", () => {
  let projectId: string;
  let organizationId: string;
  let configurationId: string;
  let ownerId: string;
  let owner: ReturnType<typeof repositoryConnectionsRouter.createCaller>;
  let editor: typeof owner;
  let editorMembershipId: string;
  let viewer: typeof owner;
  let readOnlyAdmin: typeof owner;
  let outsider: typeof owner;

  async function actor(role?: OrgRole, seatType: SeatType = "FULL") {
    const key = randomUUID();
    const user = await prisma.user.create({
      data: { email: `${key}@example.com`, clerkUserId: key,
        ...(role ? { memberships: { create: { organizationId, role, seatType } } } : {}) },
      include: { memberships: true },
    });
    return { user, caller: repositoryConnectionsRouter.createCaller({ prisma, user,
      staff: null, securityLogger: undefined, staffAttempt: { tokenConfigured: false, tokenPresented: false, actorHeaderPresented: false } }) };
  }

  async function begin() {
    const result = await owner.begin({ projectId, configurationId, approveMetadataAccess: true });
    return { ...result, state: new URL(result.url).searchParams.get("state")! };
  }

  async function verified() {
    const pending = await begin();
    await owner.finish({ state: pending.state, code: "synthetic-code" });
    return pending;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("WEB_APP_URL", "https://vaettir.synthetic.example");
    vi.stubEnv("PRODUCTION_SIGNAL_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
    const key = `repository-${randomUUID()}`;
    const tier = await prisma.planTier.findUniqueOrThrow({ where: { key: "free" } });
    const org = await prisma.organization.create({ data: { name: key, slug: key, planTierId: tier.id } });
    organizationId = org.id;
    projectId = (await prisma.project.create({ data: { organizationId, name: key, slug: key } })).id;
    const own = await actor("OWNER"); owner = own.caller; ownerId = own.user.id;
    const editorActor = await actor("EDITOR"); editor = editorActor.caller; editorMembershipId = editorActor.user.memberships[0]!.id;
    viewer = (await actor("VIEWER")).caller;
    readOnlyAdmin = (await actor("ADMIN", "READ_ONLY")).caller;
    outsider = (await actor()).caller;
    configurationId = (await owner.configureGitlab({ projectId, origin, clientId: "synthetic-client", clientSecret })).id;
    vi.mocked(verifyGitlabAuthorization).mockResolvedValue({ token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "synthetic-user" });
    vi.mocked(listGitlabRepositories).mockResolvedValue(repositories);
    vi.mocked(verifyGithubAuthorization).mockResolvedValue({ token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "github-fixture" });
    vi.mocked(listGithubRepositories).mockResolvedValue([{ id: "202", name: "team/hosted", url: "https://github.com/team/hosted", defaultBranch: "main" }]);
    vi.mocked(verifyBitbucketAuthorization).mockResolvedValue({accountId:"{fixture}",accountLabel:"Fixture Bitbucket account"});
    vi.mocked(listBitbucketRepositories).mockResolvedValue({repositories:[{id:"{repo-fixture}",name:"team/service",url:"https://bitbucket.org/team/service",defaultBranch:"main"}],hasMore:false,limitReached:false});
    vi.mocked(listAzureRepositories).mockResolvedValue({repositories:[{id:"azure-repo-fixture",name:"Project/service",url:"https://dev.azure.com/team/Project/_git/service",defaultBranch:"refs/heads/main",projectId:"azure-project-fixture",projectName:"Project"}],hasMore:false});
  });
  afterEach(() => vi.unstubAllEnvs());

  const tokenRequest=()=>({projectId,provider:"bitbucket" as const,requestId:randomUUID(),email:"fixture@example.com",workspace:"team",token:accessToken,approveMetadataAccess:true as const});
  it("retains terminal Bitbucket truncation separately from an exhausted verified scope",async()=>{
    const result=await owner.connectToken(tokenRequest());
    vi.mocked(listBitbucketRepositories).mockResolvedValueOnce({repositories:[],hasMore:false,limitReached:true});
    expect(await owner.list({id:result.id,page:10})).toMatchObject({hasMore:false,limitReached:true,listingStatus:"truncated"});
    vi.mocked(listBitbucketRepositories).mockResolvedValueOnce({repositories:[],hasMore:false,limitReached:false});
    expect(await owner.list({id:result.id,page:1})).toMatchObject({hasMore:false,limitReached:false,listingStatus:"end-of-scope"});
    await expect(owner.list({id:result.id,gitlabScope:{groupPath:"team",includeSubgroups:true,includeShared:false}})).rejects.toMatchObject({code:"BAD_REQUEST"});
  });
  it("reports connection authority separately from application administration and storage readiness",async()=>{
    expect(await owner.configurations({projectId})).toMatchObject({canConnect:true,canConfigure:true});
    expect(await editor.configurations({projectId})).toMatchObject({canConnect:false,canConfigure:false});
    expect(await viewer.configurations({projectId})).toMatchObject({canConnect:false,canConfigure:false});
    expect(await readOnlyAdmin.configurations({projectId})).toMatchObject({canConnect:false,canConfigure:false});
    vi.stubEnv("PRODUCTION_SIGNAL_ENCRYPTION_KEY","");
    expect(await editor.configurations({projectId})).toMatchObject({canConnect:false,credentialStorageReady:false});
    await expect(outsider.configurations({projectId})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(verifyBitbucketAuthorization).not.toHaveBeenCalled();
    expect(verifyGitlabAuthorization).not.toHaveBeenCalled();
  });
  it("verifies token access only after explicit consent and full editor authority",async()=>{
    const request=tokenRequest();
    await expect(viewer.connectToken(request)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(readOnlyAdmin.connectToken(request)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(outsider.connectToken(request)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(owner.connectToken({...request,approveMetadataAccess:false as never})).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(verifyBitbucketAuthorization).not.toHaveBeenCalled();
    expect(listBitbucketRepositories).not.toHaveBeenCalled();
  });
  it("keeps tokens encrypted, actor-bound and idempotent without requiring an OAuth callback",async()=>{
    vi.stubEnv("WEB_APP_URL","");
    const request=tokenRequest();const result=await owner.connectToken(request);
    const row=await prisma.repositoryConnection.findUniqueOrThrow({where:{id:result.id}});
    expect(row.configurationId).toBeNull();expect(row.status).toBe("VERIFIED");
    expect(JSON.stringify(row.encryptedToken)).not.toContain(accessToken);
    expect(JSON.parse(decryptToken(row.encryptedToken as unknown as EncryptedToken))).toMatchObject({token:accessToken,email:request.email,workspace:"team"});
    expect(JSON.stringify(await owner.mine({projectId}))).not.toContain(accessToken);
    expect(await owner.connectToken(request)).toEqual(result);
    expect(verifyBitbucketAuthorization).toHaveBeenCalledOnce();
    await expect(owner.connectToken({...request,token:"changed-fixture"})).rejects.toMatchObject({code:"CONFLICT"});
    await expect(editor.list({id:result.id})).rejects.toMatchObject({code:"NOT_FOUND"});
  });
  it("reviews token catalogs, preserves manual pins and removes only saved access",async()=>{
    const result=await owner.connectToken(tokenRequest());
    const list=await owner.list({id:result.id});
    const manual=await prisma.projectRepository.create({data:{projectId,provider:"bitbucket",url:list.repositories[0]!.url,revision:"manual-native-commit"}});
    await expect(owner.connectSelected({id:result.id,repositoryIds:["not-listed"],catalogVersion:list.catalogVersion,approved:true})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const approval={id:result.id,repositoryIds:[list.repositories[0]!.id],catalogVersion:list.catalogVersion,approved:true as const};
    await owner.connectSelected(approval);await owner.connectSelected(approval);
    expect(await prisma.projectRepository.count({where:{projectId,provider:"bitbucket"}})).toBe(1);
    expect(await prisma.projectRepository.findUnique({where:{id:manual.id}})).toMatchObject({revision:"manual-native-commit",connectionId:result.id});
    await expect(owner.disconnect({id:result.id})).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(await owner.forgetToken({id:result.id,confirmed:true})).toMatchObject({removed:true,providerRevocationRequired:true});
    expect(await prisma.projectRepository.findUnique({where:{id:manual.id}})).toMatchObject({revision:"manual-native-commit",connectionId:null,verifiedAt:null});
    expect((await prisma.repositoryConnection.findUniqueOrThrow({where:{id:result.id}})).encryptedToken).toBeNull();
    expect(revokeGithubAuthorization).not.toHaveBeenCalled();expect(revokeGitlabAuthorization).not.toHaveBeenCalled();
  });
  it("drops a token result when membership changes during provider verification",async()=>{
    const user=await prisma.user.findUniqueOrThrow({where:{id:ownerId},include:{memberships:true}});
    vi.mocked(verifyBitbucketAuthorization).mockImplementationOnce(async()=>{
      await prisma.membership.update({where:{organizationId_userId:{organizationId,userId:ownerId}},data:{role:"VIEWER"}});
      return{accountId:"{fixture}",accountLabel:"Fixture"};
    });
    await expect(owner.connectToken(tokenRequest())).rejects.toMatchObject({code:"BAD_REQUEST"});
    const stored=await prisma.repositoryConnection.findFirstOrThrow({where:{projectId,provider:"bitbucket"}});
    expect(stored.status).toBe("FAILED");expect(stored.encryptedToken).toBeNull();
    await prisma.membership.update({where:{organizationId_userId:{organizationId,userId:user.id}},data:{role:"OWNER"}});
  });
  it("recovers interrupted token verification after its deadline without saving a late result",async()=>{
    vi.mocked(verifyBitbucketAuthorization).mockImplementationOnce(async()=>{
      const pending=await prisma.repositoryConnection.findFirstOrThrow({where:{projectId,provider:"bitbucket",status:"VERIFYING"}});
      await expect(owner.forgetToken({id:pending.id,confirmed:true})).rejects.toMatchObject({code:"PRECONDITION_FAILED"});
      await prisma.repositoryConnection.update({where:{id:pending.id},data:{authorizationExpiresAt:new Date(Date.now()-1000)}});
      expect((await owner.mine({projectId}))[0]?.status).toBe("EXPIRED");
      await owner.forgetToken({id:pending.id,confirmed:true});
      return{accountId:"{fixture}",accountLabel:"Late result"};
    });
    await expect(owner.connectToken(tokenRequest())).rejects.toMatchObject({code:"BAD_REQUEST"});
    const expired=await prisma.repositoryConnection.findFirstOrThrow({where:{projectId,provider:"bitbucket"}});
    expect(expired.status).toBe("DISCONNECTED");expect(expired.encryptedToken).toBeNull();
    const retry=await owner.connectToken(tokenRequest());
    expect(retry.id).not.toBe(expired.id);
  });
  it("enriches renamed native repositories without duplicating or losing manual revisions",async()=>{
    const result=await owner.connectToken(tokenRequest());let list=await owner.list({id:result.id});
    await owner.connectSelected({id:result.id,repositoryIds:[list.repositories[0]!.id],catalogVersion:list.catalogVersion,approved:true});
    const original=await prisma.projectRepository.findFirstOrThrow({where:{projectId,provider:"bitbucket"}});
    await prisma.projectRepository.update({where:{id:original.id},data:{revision:"manual-business-release"}});
    vi.mocked(listBitbucketRepositories).mockResolvedValueOnce({repositories:[{...list.repositories[0]!,name:"team/renamed",url:"https://bitbucket.org/team/renamed"}],hasMore:false,limitReached:false});
    list=await owner.list({id:result.id});
    const approval={id:result.id,repositoryIds:[list.repositories[0]!.id],catalogVersion:list.catalogVersion,approved:true as const};
    await owner.connectSelected(approval);await owner.connectSelected(approval);
    expect(await prisma.projectRepository.count({where:{projectId,provider:"bitbucket"}})).toBe(1);
    expect(await prisma.projectRepository.findUnique({where:{id:original.id}})).toMatchObject({url:"https://bitbucket.org/team/renamed",revision:"manual-business-release"});
  });
  it("rejects private or unrelated Azure organization URLs before credentials leave Vaettir",async()=>{
    for(const organizationUrl of ["https://169.254.169.254/team","https://other.example/team","https://dev.azure.com/team?redirect=private"]){
      await expect(owner.connectToken({projectId,provider:"azure-devops",organizationUrl,requestId:randomUUID(),token:accessToken,approveMetadataAccess:true})).rejects.toMatchObject({code:"BAD_REQUEST"});
    }
    expect(listAzureRepositories).not.toHaveBeenCalled();
    const result=await owner.connectToken({projectId,provider:"azure-devops",organizationUrl:"https://dev.azure.com/team",requestId:randomUUID(),token:accessToken,approveMetadataAccess:true});
    expect((await owner.list({id:result.id})).repositories[0]).toMatchObject({id:"azure-repo-fixture",defaultBranch:"refs/heads/main",projectId:"azure-project-fixture",projectName:"Project"});
  });
  async function signalActor(role:OrgRole,seatType:SeatType="FULL"){
    const created=await actor(role,seatType);
    return{user:created.user,caller:signalRoutingRouter.createCaller({prisma,user:created.user,staff:null,securityLogger:undefined,staffAttempt:{tokenConfigured:false,tokenPresented:false,actorHeaderPresented:false}})};
  }
  it("saves a reviewed signal route atomically without overwriting project edits",async()=>{
    const {caller}=await signalActor("OWNER");
    await prisma.project.update({where:{id:projectId},data:{name:"Human renamed project",defaultBranch:"human-release"}});
    await caller.save({projectId,provider:"datadog",route:"checkout",expectedRoute:null,newDatadogSecret:"synthetic-signing-secret"});
    const saved=await prisma.project.findUniqueOrThrow({where:{id:projectId}});
    expect(saved).toMatchObject({name:"Human renamed project",defaultBranch:"human-release",datadogProjectTag:"checkout"});
    await expect(caller.save({projectId,provider:"datadog",route:"other",expectedRoute:null})).rejects.toMatchObject({code:"CONFLICT"});
    expect((await caller.readiness({projectId})).deliveryVerified).toBe(false);
  });
  it("checks live authority for routing and refuses secret replacement or partial route writes",async()=>{
    const admin=await signalActor("ADMIN");const editorSignal=await signalActor("EDITOR");
    await expect(editorSignal.caller.save({projectId,provider:"datadog",route:"checkout",expectedRoute:null,newDatadogSecret:"synthetic-signing-secret"})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect((await prisma.project.findUniqueOrThrow({where:{id:projectId}})).datadogProjectTag).toBeNull();
    await admin.caller.save({projectId,provider:"datadog",route:"checkout",expectedRoute:null,newDatadogSecret:"synthetic-signing-secret"});
    await expect(admin.caller.save({projectId,provider:"datadog",route:"other",expectedRoute:"checkout",newDatadogSecret:"replacement-signing-secret"})).rejects.toMatchObject({code:"CONFLICT"});
    await prisma.membership.update({where:{organizationId_userId:{organizationId,userId:admin.user.id}},data:{seatType:"READ_ONLY"}});
    await expect(admin.caller.save({projectId,provider:"datadog",route:"other",expectedRoute:"checkout"})).rejects.toMatchObject({code:"FORBIDDEN"});
    const secret=await prisma.organization.findUniqueOrThrow({where:{id:organizationId}});
    expect(secret.datadogWebhookSecret).toBeNull();expect(JSON.stringify(secret.encryptedDatadogWebhookSecret)).not.toContain("synthetic-signing-secret");
    expect(decryptToken(secret.encryptedDatadogWebhookSecret as unknown as EncryptedToken)).toBe("synthetic-signing-secret");
    expect((await prisma.project.findUniqueOrThrow({where:{id:projectId}})).datadogProjectTag).toBe("checkout");
  });

  it("keeps configuration secrets encrypted and out of customer responses", async () => {
    const response = await owner.configurations({ projectId });
    expect(response).toMatchObject({ storageReady: true, credentialStorageReady: true, callbackReady: true, canConfigure: true, configurations: [{ id: configurationId, provider: "gitlab", origin }] });
    expect(JSON.stringify(response)).not.toContain(clientSecret);
    expect(response.configurations[0]).not.toHaveProperty("encryptedSecret");
    const stored = await prisma.repositoryProviderConfiguration.findUniqueOrThrow({ where: { id: configurationId } });
    expect(JSON.stringify(stored.encryptedSecret)).not.toContain(clientSecret);
    expect(decryptToken(stored.encryptedSecret as unknown as EncryptedToken)).toBe(clientSecret);
    await expect(owner.configureGitlab({ projectId, origin, clientId: "replacement", clientSecret: "replacement-secret" })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("reports the exact platform gate without exposing secrets or starting OAuth", async () => {
    vi.stubEnv("PRODUCTION_SIGNAL_ENCRYPTION_KEY", "");
    const missingKey = await owner.configurations({ projectId });
    expect(missingKey).toMatchObject({ storageReady: false, credentialStorageReady: false, callbackReady: true });
    expect(JSON.stringify(missingKey)).not.toContain(clientSecret);
    await expect(owner.begin({ projectId, configurationId, approveMetadataAccess: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await prisma.repositoryConnection.count({ where: { projectId } })).toBe(0);

    vi.stubEnv("PRODUCTION_SIGNAL_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
    vi.stubEnv("WEB_APP_URL", "");
    const missingCallback = await owner.configurations({ projectId });
    expect(missingCallback).toMatchObject({ storageReady: false, credentialStorageReady: true, callbackReady: false, redirectUri: null });
    await expect(owner.begin({ projectId, configurationId, approveMetadataAccess: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await prisma.repositoryConnection.count({ where: { projectId } })).toBe(0);
  });

  it("configures hosted GitHub once and keeps its client secret encrypted", async () => {
    const saved = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    expect(saved).toMatchObject({ provider: "github", origin: "https://github.com" });
    const stored = await prisma.repositoryProviderConfiguration.findUniqueOrThrow({ where: { id: saved.id } });
    expect(JSON.stringify(stored.encryptedSecret)).not.toContain(clientSecret);
    expect(decryptToken(stored.encryptedSecret as unknown as EncryptedToken)).toBe(clientSecret);
    await expect(owner.configureGithub({ projectId, clientId: "another", clientSecret })).rejects.toMatchObject({ code: "CONFLICT" });
    for (const caller of [editor, viewer, readOnlyAdmin, outsider])
      await expect(caller.configureGithub({ projectId, clientId: "another", clientSecret })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("binds GitHub authorization to the actor, verifies once and saves only reviewed repositories", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    const url = new URL(pending.url);
    const state = url.searchParams.get("state")!;
    const stored = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(stored).toMatchObject({ provider: "github", origin: "https://github.com", stateHash: hashOAuthState(state) });
    expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(decryptToken(stored.encryptedVerifier as unknown as EncryptedToken)).digest("base64url"));
    await expect(editor.finish({ state, code: "synthetic-code" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await owner.finish({ state, code: "synthetic-code" });
    await expect(owner.finish({ state, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(verifyGithubAuthorization).toHaveBeenCalledTimes(1);
    expect(await owner.status({ id: pending.id })).toMatchObject({ status: "VERIFIED", accountLabel: "github-fixture" });
    const listed = await owner.list({ id: pending.id });
    expect(listed.repositories).toEqual([{ id: "202", name: "team/hosted", url: "https://github.com/team/hosted", defaultBranch: "main" }]);
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["missing"], catalogVersion: listed.catalogVersion, approved: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await prisma.projectRepository.count({ where: { projectId } })).toBe(0);
    await owner.connectSelected({ id: pending.id, repositoryIds: ["202", "202"], catalogVersion: listed.catalogVersion, approved: true });
    await owner.connectSelected({ id: pending.id, repositoryIds: ["202"], catalogVersion: listed.catalogVersion, approved: true });
    expect(await prisma.projectRepository.findMany({ where: { projectId } })).toEqual([expect.objectContaining({ provider: "github", externalId: "202", connectionId: pending.id })]);
  });

  it("filters only the current GitHub page and cannot approve a hidden repository ID", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    await owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" });
    vi.mocked(listGithubRepositories).mockResolvedValueOnce([
      { id: "202", name: "team/hosted", url: "https://github.com/team/hosted", defaultBranch: "main" },
      { id: "203", name: "team/hidden", url: "https://github.com/team/hidden", defaultBranch: "main" },
    ]);
    const listing = await owner.list({ id: pending.id, page: 2, search: "hosted" });
    expect(listGithubRepositories).toHaveBeenCalledWith(accessToken, 2);
    expect(listing.repositories.map(repo => repo.id)).toEqual(["202"]);
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["203"], catalogVersion: listing.catalogVersion, approved: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await prisma.projectRepository.count({ where: { projectId } })).toBe(0);
  });

  it("revokes a GitHub token before clearing the local connection and repository link", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    await owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" });
    const listing = await owner.list({ id: pending.id });
    await owner.connectSelected({ id: pending.id, repositoryIds: ["202"], catalogVersion: listing.catalogVersion, approved: true });
    await expect(owner.disconnect({ id: pending.id })).resolves.toEqual({ disconnected: true });
    expect(revokeGithubAuthorization).toHaveBeenCalledOnce();
    expect(revokeGithubAuthorization).toHaveBeenCalledWith({ clientId: "github-app-fixture", clientSecret, token: accessToken });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "DISCONNECTED", encryptedToken: null });
    expect(await prisma.projectRepository.findFirstOrThrow({ where: { projectId } })).toMatchObject({ connectionId: null, verifiedAt: null });
  });

  it("preserves the GitHub connection and repository link when upstream revocation fails", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    await owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" });
    const listing = await owner.list({ id: pending.id });
    await owner.connectSelected({ id: pending.id, repositoryIds: ["202"], catalogVersion: listing.catalogVersion, approved: true });
    const before = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    const link = await prisma.projectRepository.findFirstOrThrow({ where: { projectId } });
    vi.mocked(revokeGithubAuthorization).mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(owner.disconnect({ id: pending.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toEqual(before);
    expect(await prisma.projectRepository.findUniqueOrThrow({ where: { id: link.id } })).toEqual(link);
  });

  it("revokes a GitLab grant before disconnect and retains it when the instance cannot confirm revocation", async () => {
    const pending = await verified();
    const before = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    vi.mocked(revokeGitlabAuthorization).mockRejectedValueOnce(new Error("synthetic instance unavailable"));
    await expect(owner.disconnect({ id: pending.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toEqual(before);
    await expect(owner.removeConfiguration({ projectId, configurationId, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await owner.disconnect({ id: pending.id });
    expect(revokeGitlabAuthorization).toHaveBeenCalledWith({ origin, clientId: "synthetic-client", clientSecret, token: accessToken });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "DISCONNECTED", encryptedToken: null });
  });

  it("quarantines a GitLab token when account verification and revocation both fail", async () => {
    const pending = await begin();
    vi.mocked(verifyGitlabAuthorization).mockRejectedValueOnce(new GitlabOAuthRevocationPendingError(accessToken));
    await expect(owner.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const retained = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(retained.status).toBe("REVOCATION_PENDING");
    expect(decryptToken(retained.encryptedToken as unknown as EncryptedToken)).toBe(accessToken);
    await expect(owner.begin({ projectId, configurationId, approveMetadataAccess: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(owner.removeConfiguration({ projectId, configurationId, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await owner.disconnect({ id: pending.id });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "DISCONNECTED", encryptedToken: null });
  });

  it("retains an expired local GitHub token until upstream revocation and blocks app removal", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    await owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" });
    await prisma.repositoryConnection.update({ where: { id: pending.id }, data: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    expect(await owner.status({ id: pending.id })).toMatchObject({ status: "EXPIRED" });
    await expect(owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(owner.removeConfiguration({ projectId, configurationId: config.id, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(decryptToken((await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).encryptedToken as unknown as EncryptedToken)).toBe(accessToken);
    await owner.disconnect({ id: pending.id });
    expect(revokeGithubAuthorization).toHaveBeenCalledWith({ clientId: "github-app-fixture", clientSecret, token: accessToken });
    await owner.removeConfiguration({ projectId, configurationId: config.id, confirmed: true });
  });

  it("revokes an issued GitHub token if membership changes before persistence", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    vi.mocked(verifyGithubAuthorization).mockImplementationOnce(async () => {
      await prisma.membership.update({ where: { organizationId_userId: { organizationId, userId: ownerId } }, data: { role: "VIEWER" } });
      return { token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "github-fixture" };
    });
    await expect(owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(revokeGithubAuthorization).toHaveBeenCalledWith({ clientId: "github-app-fixture", clientSecret, token: accessToken });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "FAILED", encryptedToken: null });
  });

  it("quarantines an issued GitHub token when both verification and revocation fail, then retries disconnect", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    vi.mocked(verifyGithubAuthorization).mockRejectedValueOnce(new GithubOAuthRevocationPendingError(accessToken));
    await expect(owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const retained = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(retained.status).toBe("REVOCATION_PENDING");
    expect(decryptToken(retained.encryptedToken as unknown as EncryptedToken)).toBe(accessToken);
    await expect(owner.removeConfiguration({ projectId, configurationId: config.id, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await owner.disconnect({ id: pending.id });
    expect(revokeGithubAuthorization).toHaveBeenCalledWith({ clientId: "github-app-fixture", clientSecret, token: accessToken });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "DISCONNECTED", encryptedToken: null });
  });

  it("quarantines a GitHub token when persistence fails and upstream revocation fails", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const admin = (await actor("ADMIN")).caller;
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    vi.mocked(verifyGithubAuthorization).mockImplementationOnce(async () => {
      await prisma.membership.update({ where: { organizationId_userId: { organizationId, userId: ownerId } }, data: { role: "VIEWER" } });
      return { token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "github-fixture" };
    });
    vi.mocked(revokeGithubAuthorization).mockRejectedValueOnce(new Error("synthetic provider failure"));
    await expect(owner.finish({ state: new URL(pending.url).searchParams.get("state")!, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const retained = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(retained.status).toBe("REVOCATION_PENDING");
    expect(decryptToken(retained.encryptedToken as unknown as EncryptedToken)).toBe(accessToken);
    await expect(admin.removeConfiguration({ projectId, configurationId: config.id, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await admin.revocableGrants({ projectId, provider: "github" })).toEqual([expect.objectContaining({ id: pending.id, status: "REVOCATION_PENDING", projectId })]);
    await admin.disconnect({ id: pending.id });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "DISCONNECTED", encryptedToken: null });
  });

  it("lets a full-seat administrator cancel an abandoned GitHub authorization without seeing another tenant", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    const admin = (await actor("ADMIN")).caller;
    const foreignKey = randomUUID();
    const foreignOrg = await prisma.organization.create({ data: { name: foreignKey, slug: foreignKey, planTierId: (await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } })).planTierId } });
    const foreignProject = await prisma.project.create({ data: { organizationId: foreignOrg.id, name: foreignKey, slug: foreignKey } });
    const foreignActor = await prisma.user.create({ data: { email: `${foreignKey}@example.com`, clerkUserId: foreignKey, memberships: { create: { organizationId: foreignOrg.id, role: "OWNER", seatType: "FULL" } } } });
    const foreignConfig = await prisma.repositoryProviderConfiguration.create({ data: { organizationId: foreignOrg.id, provider: "github", origin: "https://github.com", clientId: "foreign-fixture", encryptedSecret: {}, createdById: foreignActor.id } });
    const foreignGrant = await prisma.repositoryConnection.create({ data: { projectId: foreignProject.id, organizationId: foreignOrg.id, actorId: foreignActor.id, configurationId: foreignConfig.id, provider: "github", origin: "https://github.com", stateHash: randomUUID(), authorizationExpiresAt: new Date(Date.now() + 600000) } });
    expect(await admin.revocableGrants({ projectId, provider: "github" })).toEqual([expect.objectContaining({ id: pending.id, status: "PENDING" })]);
    await expect(outsider.revocableGrants({ projectId, provider: "github" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(admin.disconnect({ id: foreignGrant.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: foreignGrant.id } })).toMatchObject({ status: "PENDING" });
    await admin.disconnect({ id: pending.id });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "DISCONNECTED", encryptedToken: null });
    expect(revokeGithubAuthorization).not.toHaveBeenCalled();
  });

  it("rechecks administrator membership when canceling an unissued GitHub attempt", async () => {
    const config = await owner.configureGithub({ projectId, clientId: "github-app-fixture", clientSecret });
    const pending = await owner.begin({ projectId, configurationId: config.id, approveMetadataAccess: true });
    const admin = await actor("ADMIN");
    await prisma.membership.update({ where: { organizationId_userId: { organizationId, userId: admin.user.id } }, data: { role: "VIEWER" } });
    await expect(admin.caller.disconnect({ id: pending.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "PENDING" });
  });

  it("enforces tenant, role, full seat, and explicit metadata approval", async () => {
    await expect(outsider.configurations({ projectId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const caller of [editor, viewer, readOnlyAdmin]) {
      await expect(caller.configureGitlab({ projectId, origin: "https://another.synthetic.example", clientId: "id", clientSecret })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    for (const caller of [viewer, readOnlyAdmin, outsider]) {
      await expect(caller.begin({ projectId, configurationId, approveMetadataAccess: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(owner.begin({ projectId, configurationId, approveMetadataAccess: false as true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const anotherOrg = await prisma.organization.create({ data: { name: "Other synthetic tenant", slug: randomUUID(), planTierId: (await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } })).planTierId } });
    const foreign = await prisma.repositoryProviderConfiguration.create({ data: { organizationId: anotherOrg.id, provider: "gitlab", origin, clientId: "foreign", encryptedSecret: {}, createdById: ownerId } });
    await expect(owner.begin({ projectId, configurationId: foreign.id, approveMetadataAccess: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(verifyGitlabAuthorization).not.toHaveBeenCalled();
  });

  it("binds real unpredictable state and PKCE to the initiating actor", async () => {
    const pending = await begin();
    await expect(begin()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const row = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(row.stateHash).toBe(hashOAuthState(pending.state));
    const verifier = decryptToken(row.encryptedVerifier as unknown as EncryptedToken);
    expect(new URL(pending.url).searchParams.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(new URL(pending.url).searchParams.get("code_challenge_method")).toBe("S256");
    await expect(editor.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(editor.status({ id: pending.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owner.finish({ state: "x".repeat(43), code: "synthetic-code" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(verifyGitlabAuthorization).not.toHaveBeenCalled();
    await owner.disconnect({ id: pending.id });
    const second = await begin();
    expect(second.state).not.toBe(pending.state);
  });

  it("consumes denied authorization without exchange and rejects replay", async () => {
    const pending = await begin();
    await expect(owner.finish({ state: pending.state, denied: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await owner.status({ id: pending.id })).toMatchObject({ status: "CANCELED" });
    await expect(owner.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(verifyGitlabAuthorization).not.toHaveBeenCalled();
  });

  it("refuses expired authorization before provider exchange", async () => {
    const pending = await begin();
    await prisma.repositoryConnection.update({ where: { id: pending.id }, data: { authorizationExpiresAt: new Date(Date.now() - 1000) } });
    await expect(owner.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(verifyGitlabAuthorization).not.toHaveBeenCalled();
  });

  it("verifies once, removes the verifier, and never exposes provider credentials", async () => {
    const pending = await verified();
    expect(verifyGitlabAuthorization).toHaveBeenCalledTimes(1);
    await expect(owner.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const stored = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(stored.encryptedVerifier).toBeNull();
    expect(decryptToken(stored.encryptedToken as unknown as EncryptedToken)).toBe(accessToken);
    const status = await owner.status({ id: pending.id });
    expect(status).toMatchObject({ status: "VERIFIED", accountLabel: "synthetic-user" });
    expect(JSON.stringify(status)).not.toContain(accessToken);
    expect(status).not.toHaveProperty("encryptedToken");
  });

  it("does not retain provider tokens when membership is revoked during verification", async () => {
    const pending = await begin();
    vi.mocked(verifyGitlabAuthorization).mockImplementationOnce(async () => {
      await prisma.membership.delete({ where: { organizationId_userId: { organizationId, userId: ownerId } } });
      return { token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "synthetic-user" };
    });
    await expect(owner.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "FAILED", encryptedToken: null });
  });

  it("requires verified, current listing evidence and rejects unknown repository IDs", async () => {
    const pending = await begin();
    await expect(owner.list({ id: pending.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(listGitlabRepositories).not.toHaveBeenCalled();
    await owner.finish({ state: pending.state, code: "synthetic-code" });
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion: "0".repeat(64), approved: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const listing = await owner.list({ id: pending.id });
    expect(listing).toMatchObject({ repositories, hasMore: false, catalogVersion: expect.any(String) });
    const { catalogVersion } = listing;
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["unlisted"], catalogVersion, approved: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion, approved: false as true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await prisma.projectRepository.count({ where: { projectId } })).toBe(0);
    await prisma.repositoryConnection.update({ where: { id: pending.id }, data: { catalogAt: new Date(Date.now() - 660000) } });
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion, approved: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("connects identical selections idempotently while preserving a human-pinned revision", async () => {
    const pending = await verified();
    const { catalogVersion } = await owner.list({ id: pending.id });
    const manual = await prisma.projectRepository.create({ data: { projectId, provider: "gitlab", url: repositories[0]!.url, revision: "human-pinned-release-sha" } });
    const input = { id: pending.id, repositoryIds: ["101", "101"], catalogVersion, approved: true as const };
    expect(await owner.connectSelected(input)).toEqual({ connected: 1 });
    expect(await owner.connectSelected(input)).toEqual({ connected: 1 });
    expect(await prisma.projectRepository.findMany({ where: { projectId } })).toEqual([
      expect.objectContaining({ id: manual.id, revision: "human-pinned-release-sha", externalId: "101", connectionId: pending.id }),
    ]);
  });

  it("rechecks membership at selection commit even when the request context is stale", async () => {
    const pending = await verified();
    const { catalogVersion } = await owner.list({ id: pending.id });
    await prisma.membership.update({ where: { organizationId_userId: { organizationId, userId: ownerId } }, data: { role: "VIEWER" } });
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion, approved: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await prisma.projectRepository.count({ where: { projectId } })).toBe(0);
  });

  it("does not publish authorization completed after organization suspension", async () => {
    const pending = await begin();
    vi.mocked(verifyGitlabAuthorization).mockImplementationOnce(async () => {
      await prisma.organization.update({ where: { id: organizationId }, data: { suspendedAt: new Date() } });
      return { token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "synthetic-user" };
    });
    await expect(owner.finish({ state: pending.state, code: "synthetic-code" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const stored = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(stored.status).not.toBe("VERIFIED");
    expect(stored.encryptedToken).toBeNull();
  });

  it.each(["revoked", "suspended"] as const)("does not publish a delayed repository list after access is %s", async change => {
    const pending = await verified();
    vi.mocked(listGitlabRepositories).mockImplementationOnce(async () => {
      if (change === "revoked") await prisma.membership.delete({ where: { organizationId_userId: { organizationId, userId: ownerId } } });
      else await prisma.organization.update({ where: { id: organizationId }, data: { suspendedAt: new Date() } });
      return repositories;
    });
    await expect(owner.list({ id: pending.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const stored = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(stored.catalog).toBeNull();
    expect(stored.catalogAt).toBeNull();
  });

  it("reports expired tokens truthfully and refuses a new list or selection", async () => {
    const pending = await verified();
    const { catalogVersion } = await owner.list({ id: pending.id });
    await prisma.repositoryConnection.update({ where: { id: pending.id }, data: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    expect(await owner.status({ id: pending.id })).toMatchObject({ status: "EXPIRED" });
    const calls = vi.mocked(listGitlabRepositories).mock.calls.length;
    await expect(owner.list({ id: pending.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion, approved: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(listGitlabRepositories).toHaveBeenCalledTimes(calls);
  });

  it("blocks disconnect during verification so a delayed authorization is not orphaned", async () => {
    const pending = await begin();
    vi.mocked(verifyGitlabAuthorization).mockImplementationOnce(async () => {
      await expect(owner.disconnect({ id: pending.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      return { token: accessToken, expiresAt: new Date(Date.now() + 3600000), accountLabel: "synthetic-user" };
    });
    await owner.finish({ state: pending.state, code: "synthetic-code" });
    const stored = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(stored).toMatchObject({ status: "VERIFIED", encryptedVerifier: null, catalog: null });
    expect(decryptToken(stored.encryptedToken as unknown as EncryptedToken)).toBe(accessToken);
  });

  it("disconnect wins against a delayed repository list without deleting registered evidence", async () => {
    const pending = await verified();
    const { catalogVersion } = await owner.list({ id: pending.id });
    await owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion, approved: true });
    const before = await prisma.projectRepository.findFirstOrThrow({ where: { projectId } });
    vi.mocked(listGitlabRepositories).mockImplementationOnce(async () => {
      await owner.disconnect({ id: pending.id });
      return repositories;
    });
    await expect(owner.list({ id: pending.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const stored = await prisma.repositoryConnection.findUniqueOrThrow({ where: { id: pending.id } });
    expect(stored).toMatchObject({ status: "DISCONNECTED", encryptedToken: null, catalog: null });
    expect(await prisma.projectRepository.findUniqueOrThrow({ where: { id: before.id } })).toMatchObject({ id: before.id, url: before.url, revision: before.revision });
  });

  it("rejects a stale catalog snapshot even when the selected ID still exists", async () => {
    const pending = await verified();
    const first = await owner.list({ id: pending.id });
    vi.mocked(listGitlabRepositories).mockResolvedValueOnce([{ ...repositories[0]!, name: "synthetic/renamed-service", url: `${origin}/synthetic/renamed-service` }]);
    const second = await owner.list({ id: pending.id });
    expect(second.catalogVersion).not.toBe(first.catalogVersion);
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion: first.catalogVersion, approved: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await prisma.projectRepository.count({ where: { projectId } })).toBe(0);
    expect(await owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion: second.catalogVersion, approved: true })).toEqual({ connected: 1 });
  });

  it("keeps reviewed selections across verified pages and expires the accumulated catalog", async () => {
    const pending = await verified();
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: String(101 + index),
      name: `synthetic/repository-${index}`, url: `${origin}/synthetic/repository-${index}`, defaultBranch: "main" }));
    const later = { id: "201", name: "synthetic/repository-100", url: `${origin}/synthetic/repository-100`, defaultBranch: "main" };
    vi.mocked(listGitlabRepositories).mockResolvedValueOnce(firstPage).mockResolvedValueOnce([later]);
    const first = await owner.list({ id: pending.id, page: 1 });
    expect(first).toMatchObject({ hasMore: true, catalogReset: true });
    const second = await owner.list({ id: pending.id, page: 2 });
    expect(second).toMatchObject({ hasMore: false, catalogReset: false });
    expect(second.catalogVersion).not.toBe(first.catalogVersion);
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101", "201"],
      catalogVersion: first.catalogVersion, approved: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await owner.connectSelected({ id: pending.id, repositoryIds: ["101", "201"],
      catalogVersion: second.catalogVersion, approved: true })).toEqual({ connected: 2 });
    expect(await prisma.projectRepository.count({ where: { projectId } })).toBe(2);
    await prisma.repositoryConnection.update({ where: { id: pending.id }, data: { catalogAt: new Date(Date.now() - 660_000) } });
    const renewed = await owner.list({ id: pending.id, page: 1 });
    expect(renewed.catalogReset).toBe(true);
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["201"],
      catalogVersion: renewed.catalogVersion, approved: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects a captured approval after an identical catalog is renewed", async () => {
    const pending = await verified();
    const first = await owner.list({ id: pending.id });
    await prisma.repositoryConnection.update({ where: { id: pending.id }, data: { catalogAt: new Date(Date.now() - 660_000) } });
    const renewed = await owner.list({ id: pending.id });
    expect(renewed.repositories).toEqual(first.repositories);
    expect(renewed.catalogVersion).not.toBe(first.catalogVersion);
    await expect(owner.connectSelected({ id: pending.id, repositoryIds: ["101"],
      catalogVersion: first.catalogVersion, approved: true })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("removes app credentials and connections only for an admin, retaining repository references", async () => {
    const pending = await verified();
    const listing = await owner.list({ id: pending.id });
    await owner.connectSelected({ id: pending.id, repositoryIds: ["101"], catalogVersion: listing.catalogVersion, approved: true });
    const before = await prisma.projectRepository.findFirstOrThrow({ where: { projectId } });
    await expect(editor.removeConfiguration({ projectId, configurationId, confirmed: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(owner.removeConfiguration({ projectId, configurationId, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await owner.disconnect({ id: pending.id });
    await owner.removeConfiguration({ projectId, configurationId, confirmed: true });
    expect(await prisma.repositoryProviderConfiguration.findUnique({ where: { id: configurationId } })).toBeNull();
    expect(await prisma.repositoryConnection.findUnique({ where: { id: pending.id } })).toBeNull();
    expect(await prisma.projectRepository.findUniqueOrThrow({ where: { id: before.id } })).toMatchObject({ id: before.id, url: before.url, connectionId: null, verifiedAt: null });
  });

  it("blocks config removal during verification rather than discarding an issued credential", async () => {
    const pending = await begin();
    vi.mocked(verifyGitlabAuthorization).mockImplementationOnce(async () => {
      await expect(owner.removeConfiguration({ projectId, configurationId, confirmed: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      return { token: accessToken, expiresAt: new Date(Date.now()+3600000), accountLabel: "synthetic-user" };
    });
    await owner.finish({ state: pending.state, code: "synthetic-code" });
    expect(await prisma.repositoryConnection.findUnique({ where: { id: pending.id } })).toMatchObject({ status: "VERIFIED" });
  });

  it("does not silently take over another actor's existing repository connection", async () => {
    const first = await verified();
    const firstList = await owner.list({ id: first.id });
    await owner.connectSelected({ id: first.id, repositoryIds: ["101"], catalogVersion: firstList.catalogVersion, approved: true });
    const original = await prisma.projectRepository.findFirstOrThrow({ where: { projectId } });
    await prisma.projectAdministrator.create({data:{projectId,organizationId,membershipId:editorMembershipId,grantedById:ownerId}});
    const second = await editor.begin({ projectId, configurationId, approveMetadataAccess: true });
    await editor.finish({ state: new URL(second.url).searchParams.get("state")!, code: "synthetic-editor-code" });
    const secondList = await editor.list({ id: second.id });
    await expect(editor.connectSelected({ id: second.id, repositoryIds: ["101"], catalogVersion: secondList.catalogVersion, approved: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await prisma.projectRepository.findUniqueOrThrow({ where: { id: original.id } })).toEqual(original);
    await expect(editor.disconnect({ id: first.id })).resolves.toEqual({ disconnected: true });
  });
});
