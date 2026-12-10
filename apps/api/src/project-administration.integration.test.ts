import { describe, expect, it } from "vitest";
import { prisma } from "@vaettir/db";
import { appRouter } from "./router.js";
import { createContext } from "./trpc.js";
import { lockProjectAdministrator } from "./services/projectAdministration.js";

const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const isolated =
  url &&
  ["localhost", "127.0.0.1"].includes(url.hostname) &&
  /test/i.test(url.pathname) &&
  !url.searchParams.has("host");

describe.skipIf(!isolated)("project administration isolation", () => {
  it("separates account, project, provider and key authority using real memberships", async () => {
    const stamp = `synthetic-project-admin-${Date.now()}`;
    const tier = await prisma.planTier.findUniqueOrThrow({
      where: { key: "free" },
    });
    const org = await prisma.organization.create({
      data: { name: stamp, slug: stamp, planTierId: tier.id },
    });
    const other = await prisma.organization.create({
      data: {
        name: `${stamp}-foreign`,
        slug: `${stamp}-foreign`,
        planTierId: tier.id,
      },
    });
    const project = await prisma.project.create({
      data: {
        organizationId: org.id,
        name: "Synthetic assigned",
        slug: "assigned",
        caseKey: "syn",
      },
    });
    const sibling = await prisma.project.create({
      data: {
        organizationId: org.id,
        name: "Synthetic unassigned",
        slug: "unassigned",
        caseKey: "other",
      },
    });
    async function actor(
      suffix: string,
      role: "OWNER" | "ADMIN" | "EDITOR" | "VIEWER",
      organizationId = org.id,
    ) {
      const user = await prisma.user.create({
        data: {
          email: `${stamp}-${suffix}@example.com`,
          clerkUserId: `${stamp}-${suffix}`,
          memberships: { create: { organizationId, role, seatType: "FULL" } },
        },
        include: { memberships: true },
      });
      return {
        user,
        caller: appRouter.createCaller({
          prisma,
          user,
          authenticatedClerkSubject: user.clerkUserId,
        }),
      };
    }
    const owner = await actor("owner", "OWNER");
    const accountAdmin = await actor("admin", "ADMIN");
    const editor = await actor("editor", "EDITOR");
    const foreign = await actor("foreign", "EDITOR", other.id);
    const membership = editor.user.memberships[0]!;

    await expect(
      editor.caller.apiKeys.create({
        organizationId: org.id,
        name: "Denied account key",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      editor.caller.project.setAdministrator({
        projectId: project.id,
        membershipId: membership.id,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      editor.caller.atlassianConnections.begin({
        projectId: project.id,
        originalOrganizationId: org.id,
        expectedClerkActorId: editor.user.clerkUserId,
        product: "jira",
        requestId: crypto.randomUUID(),
        approveMetadataAccess: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await owner.caller.project.setAdministrator({
      projectId: project.id,
      membershipId: membership.id,
      enabled: true,
    });
    expect(
      (await editor.caller.project.byId({ id: project.id })).canAdmin,
    ).toBe(true);
    expect(
      (await editor.caller.project.byId({ id: sibling.id })).canAdmin,
    ).toBe(false);
    await expect(
      editor.caller.project.administrators({ projectId: sibling.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      editor.caller.organization.listInvitations({ organizationId: org.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      editor.caller.organization.createBillingPortalSession({
        organizationId: org.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      editor.caller.project.setAdministrator({
        projectId: project.id,
        membershipId: foreign.user.memberships[0]!.id,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      prisma.projectAdministrator.create({
        data: {
          projectId: project.id,
          organizationId: org.id,
          membershipId: foreign.user.memberships[0]!.id,
          grantedById: owner.user.id,
        },
      }),
    ).rejects.toBeTruthy();

    const credentials = {
      actorId: owner.user.id,
      organizationId: org.id,
      provider: "gitlab",
      origin: "https://gitlab.synthetic.example",
      status: "VERIFIED",
      encryptedToken: { synthetic: true },
      authorizationExpiresAt: new Date(Date.now() + 60000),
    };
    const connected = await prisma.repositoryConnection.create({
      data: {
        ...credentials,
        projectId: project.id,
        stateHash: crypto.randomUUID(),
      },
    });
    const untouched = await prisma.repositoryConnection.create({
      data: {
        ...credentials,
        projectId: sibling.id,
        stateHash: crypto.randomUUID(),
      },
    });
    await expect(
      editor.caller.projectConnections.disconnect({
        projectId: project.id,
        kind: "repository",
        id: untouched.id,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      editor.caller.projectConnections.disconnect({
        projectId: project.id,
        kind: "repository",
        id: connected.id,
        confirmed: true,
      }),
    ).resolves.toMatchObject({ disconnected: true });
    expect(
      (
        await prisma.repositoryConnection.findUniqueOrThrow({
          where: { id: untouched.id },
        })
      ).status,
    ).toBe("VERIFIED");
    expect(
      (
        await prisma.repositoryConnection.findUniqueOrThrow({
          where: { id: connected.id },
        })
      ).encryptedToken,
    ).toBeNull();
    await expect(
      accountAdmin.caller.projectConnections.disconnect({
        projectId: sibling.id,
        kind: "repository",
        id: untouched.id,
        confirmed: true,
      }),
    ).resolves.toMatchObject({ disconnected: true });

    const issued = await editor.caller.apiKeys.create({
      organizationId: org.id,
      projectId: project.id,
      name: "Synthetic read key",
      role: "VIEWER",
      permissions: ["READ_CASES"],
    });
    const key = await prisma.apiKey.findUniqueOrThrow({
      where: { id: issued.id },
    });
    expect(key.projectId).toBe(project.id);
    expect(issued.key.startsWith("vtp_")).toBe(true);
    expect(issued.key.startsWith("vt_")).toBe(false);
    await expect(
      editor.caller.apiKeys.create({
        organizationId: org.id,
        projectId: sibling.id,
        name: "Denied sibling key",
        permissions: ["READ_CASES"],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      editor.caller.apiKeys.create({
        organizationId: org.id,
        projectId: project.id,
        name: "Denied privilege",
        role: "ADMIN",
        permissions: ["READ_CASES"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const request = {
      req: {
        headers: { authorization: `Bearer ${issued.key}` },
        log: { warn() {}, info() {} },
      },
    } as unknown as Parameters<typeof createContext>[0];
    const resolved = await createContext(request);
    expect(resolved.apiKeyProjectId).toBe(project.id);
    const keyCaller = appRouter.createCaller(resolved);
    await expect(
      keyCaller.testCases.list({ projectId: project.id }),
    ).resolves.toEqual([]);
    await expect(
      keyCaller.testCases.list({ projectId: sibling.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(keyCaller.organization.mine()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      keyCaller.apiKeys.list({ organizationId: org.id, projectId: project.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      keyCaller.testRuns.list({ projectId: project.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await accountAdmin.caller.apiKeys.revoke({ id: issued.id });
    expect(
      (await prisma.apiKey.findUniqueOrThrow({ where: { id: issued.id } }))
        .revokedAt,
    ).not.toBeNull();

    expect((await createContext(request)).user).toBeNull();
    await expect(
      accountAdmin.caller.organization.updateMember({
        membershipId: membership.id,
        role: "OWNER",
        seatType: "FULL",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      accountAdmin.caller.organization.removeMember({
        membershipId: owner.user.memberships[0]!.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      owner.caller.organization.removeMember({
        membershipId: owner.user.memberships[0]!.id,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const secondOwner = await actor("second-owner", "OWNER");
    const reviewMembers = await prisma.membership.findMany({
      where: { organizationId: org.id },
    });
    const review = (revoked: string[]) => ({
      organizationId: org.id,
      period: "synthetic-owner-boundary",
      decisions: reviewMembers.map((m) => ({
        membershipId: m.id,
        decision: (revoked.includes(m.id) ? "REVOKED" : "CONFIRMED") as
          "REVOKED" | "CONFIRMED",
      })),
    });
    const reviewCount = await prisma.accessReview.count({
      where: { organizationId: org.id },
    });
    await expect(
      accountAdmin.caller.organization.submitAccessReview(
        review([secondOwner.user.memberships[0]!.id]),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await prisma.membership.findUnique({
        where: { id: secondOwner.user.memberships[0]!.id },
      }),
    ).not.toBeNull();
    expect(
      await prisma.accessReview.count({ where: { organizationId: org.id } }),
    ).toBe(reviewCount);
    await expect(
      owner.caller.organization.submitAccessReview(
        review([
          owner.user.memberships[0]!.id,
          secondOwner.user.memberships[0]!.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await accountAdmin.caller.organization.submitAccessReview(review([]));
    await owner.caller.organization.submitAccessReview(
      review([secondOwner.user.memberships[0]!.id]),
    );
    expect(
      await prisma.membership.findUnique({
        where: { id: secondOwner.user.memberships[0]!.id },
      }),
    ).toBeNull();
    await owner.caller.project.setAdministrator({
      projectId: project.id,
      membershipId: membership.id,
      enabled: false,
    });
    expect(
      (await editor.caller.project.byId({ id: project.id })).canAdmin,
    ).toBe(false);
    await expect(
      editor.caller.apiKeys.list({
        organizationId: org.id,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      prisma.$transaction((tx) =>
        lockProjectAdministrator(tx, project.id, org.id, editor.user.id),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
