import { describe, expect, it, vi } from "vitest";

vi.mock("@vaettir/db", () => ({ Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } }));
vi.mock("./identityDirectorySettings.js", () => ({ requireIdentityAdministrator: vi.fn(async () => undefined) }));
vi.mock("./auditLog.js", () => ({ recordAudit: vi.fn(async () => undefined) }));

import { bindIdentityProvider } from "./identityDirectorySetup.js";

describe("bindIdentityProvider", () => {
  it("creates the binding with only schema fields, ignoring request-only flags", async () => {
    const create = vi.fn(async () => ({ revision: 1 }));
    const tx = {
      $queryRaw: vi.fn(async () => []),
      identityProviderBinding: { findUnique: vi.fn(async () => null), create },
    };
    const db = { $transaction: vi.fn(async (work: (t: typeof tx) => unknown) => work(tx)) };
    const provider = {
      users: {
        getOrganizationMembershipList: vi.fn(async () => ({
          totalCount: 1,
          data: [{ publicUserData: { userId: "user_1" }, permissions: ["org:sys_entconns:manage"], organization: { id: "org_clerk", name: "Org" } }],
        })),
      },
    };
    const input = { organizationId: "org_local", clerkOrganizationId: "org_clerk", confirmed: true as const };

    const result = await bindIdentityProvider(db as never, { userId: "u1", clerkSubject: "user_1", workspaceOrganizationId: "org_local" } as never, input, provider as never);

    expect(result).toEqual({ revision: 1 });
    expect(create).toHaveBeenCalledWith({ data: { organizationId: "org_local", clerkOrganizationId: "org_clerk", setupEnabled: true } });
  });
});
