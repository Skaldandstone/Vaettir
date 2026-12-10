import { TRPCError } from "@trpc/server";
import type { Prisma, PrismaClient } from "@vaettir/db";

type Database = Prisma.TransactionClient | PrismaClient;
export async function hasProjectAdministration(
  db: Database,
  projectId: string,
  membership: { id: string; role: string; seatType: string },
) {
  if (membership.seatType !== "FULL") return false;
  if (["OWNER", "ADMIN"].includes(membership.role)) return true;
  if (membership.role !== "EDITOR") return false;
  return !!(await db.projectAdministrator.findUnique({
    where: {
      projectId_membershipId: { projectId, membershipId: membership.id },
    },
  }));
}

// Call after the existing organization/membership locks, including SHARE locks.
export async function assertProjectAdministrator(
  db: Prisma.TransactionClient,
  projectId: string,
  organizationId: string,
  userId: string,
) {
  const member = await db.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
  });
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { organizationId: true },
  });
  if (
    !member ||
    project?.organizationId !== organizationId ||
    !(await hasProjectAdministration(db, projectId, member))
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Project admin access changed. Refresh and try again.",
    });
}

// Same organization -> membership -> project lock order as credential writers.
// Grant removal takes these locks too, so stale sessions cannot retain access.
export async function lockProjectAdministrator(
  db: Prisma.TransactionClient,
  projectId: string,
  organizationId: string,
  userId: string,
) {
  const org = await db.$queryRaw<
    Array<{ suspendedAt: Date | null }>
  >`SELECT "suspendedAt" FROM "Organization" WHERE id=${organizationId} FOR UPDATE`;
  await db.$queryRaw`SELECT id FROM "Membership" WHERE "organizationId"=${organizationId} AND "userId"=${userId} FOR UPDATE`;
  const membership = await db.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
  });
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { organizationId: true },
  });
  if (
    !org[0] ||
    org[0].suspendedAt ||
    project?.organizationId !== organizationId ||
    !membership ||
    !(await hasProjectAdministration(db, projectId, membership))
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Project admin access required.",
    });
  return membership;
}

export const PROJECT_KEY_PERMISSIONS = [
  "READ_CASES",
  "WRITE_CASES",
  "READ_RUNS",
  "SUBMIT_RESULTS",
] as const;
const keyRoutes: Record<string, string[]> = {
  READ_CASES: ["testCases.list", "testCases.byId"],
  WRITE_CASES: ["testCases.create", "testCases.update"],
  READ_RUNS: ["testRuns.list", "testRuns.byId"],
  SUBMIT_RESULTS: ["testRuns.ingestJUnit"],
};
export function projectKeyAllows(permissions: string[], path: string) {
  return permissions.some((permission) =>
    keyRoutes[permission]?.includes(path),
  );
}
