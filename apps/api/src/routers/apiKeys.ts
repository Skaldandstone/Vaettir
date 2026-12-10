import { lockProjectAdministrator, PROJECT_KEY_PERMISSIONS } from "../services/projectAdministration.js";
import { z } from "@vaettir/core/dist/validation.js";
import { TRPCError } from "@trpc/server";
import { Prisma } from "@vaettir/db";
import { router, protectedProcedure, requireOrgRole, requireProjectAccess } from "../trpc.js";
import { generateApiKey } from "../services/apiKeyAuth.js";

const ROLES = z.enum(["VIEWER", "COMPLIANCE_AUDITOR", "EDITOR", "ADMIN"]);

async function requireLiveKeyAdmin(tx: Prisma.TransactionClient, organizationId: string, userId: string, fullSeat: boolean) {
  // Lock both rows through the credential write. Member removal and staff
  // ownership transfers do not all take the organization lock.
  const org = await tx.$queryRaw<Array<{ suspendedAt: Date | null }>>`SELECT "suspendedAt" FROM "Organization" WHERE "id"=${organizationId} FOR UPDATE`;
  const member = await tx.$queryRaw<Array<{ role: string; seatType: string }>>`SELECT "role", "seatType" FROM "Membership" WHERE "organizationId"=${organizationId} AND "userId"=${userId} FOR UPDATE`;
  if (!org[0] || org[0].suspendedAt || !member[0] || !["OWNER", "ADMIN"].includes(member[0].role) || (fullSeat && member[0].seatType !== "FULL")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Current workspace administrator access is required." });
  }
}

export const apiKeysRouter = router({
  list: protectedProcedure
    .input(z.object({ organizationId: z.string(), projectId: z.string().optional() }))
    .output(
      z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          keyPrefix: z.string(),
          role: z.string(),
          projectId: z.string().nullable(),
          permissions: z.array(z.string()),
          createdAt: z.date(),
          lastUsedAt: z.date().nullable(),
          revokedAt: z.date().nullable(),
        }),
      ),
    )
    .query(async ({ ctx, input }) => {
      if (input.projectId) {
        const { project } = await requireProjectAccess(ctx, input.projectId, "ADMIN");
        if (project.organizationId !== input.organizationId) throw new TRPCError({ code: "FORBIDDEN" });
      } else requireOrgRole(ctx, input.organizationId, "ADMIN");
      return ctx.prisma.$transaction(async tx => {
        if (input.projectId) await lockProjectAdministrator(tx, input.projectId, input.organizationId, ctx.user.id);
        else await requireLiveKeyAdmin(tx, input.organizationId, ctx.user.id, false);
        return tx.apiKey.findMany({
          where: { organizationId: input.organizationId, ...(input.projectId ? { projectId: input.projectId } : {}) },
          orderBy: { createdAt: "desc" },
        });
      });
    }),

  // Only ADMIN+ can mint a service token -- it's a standing credential that
  // can act on the org (scoped to whatever role it's granted), not
  // something an EDITOR should be able to hand out on their own.
  create: protectedProcedure
    .input(z.object({ organizationId: z.string(), name: z.string().min(1), role: ROLES.default("EDITOR"), projectId: z.string().optional(), permissions: z.array(z.enum(PROJECT_KEY_PERMISSIONS)).min(1).optional() }))
    .output(z.object({ id: z.string(), key: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (input.projectId) {
        const { project } = await requireProjectAccess(ctx, input.projectId, "ADMIN");
        if (project.organizationId !== input.organizationId) throw new TRPCError({ code: "FORBIDDEN" });
      } else requireOrgRole(ctx, input.organizationId, "ADMIN");
      if (input.projectId && (!input.permissions?.length || !["VIEWER", "EDITOR"].includes(input.role) || (input.role === "VIEWER" && input.permissions.some(p => ["WRITE_CASES", "SUBMIT_RESULTS"].includes(p)))))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose project permissions within the key role." });
      const { rawKey, hashedKey, keyPrefix } = generateApiKey(!!input.projectId);

      const created = await ctx.prisma.$transaction(async (tx) => {
        if (input.projectId) await lockProjectAdministrator(tx, input.projectId, input.organizationId, ctx.user.id);
        else await requireLiveKeyAdmin(tx, input.organizationId, ctx.user.id, true);
        const serviceUser = await tx.user.create({
          data: {
            clerkUserId: `apikey_${keyPrefix}_${Date.now()}`,
            email: `apikey+${keyPrefix}@vaettir.internal`,
            name: `API: ${input.name}`,
          },
        });
        await tx.membership.create({
          data: { organizationId: input.organizationId, userId: serviceUser.id, role: input.role, seatType: "FULL" },
        });
        return tx.apiKey.create({
          data: {
            organizationId: input.organizationId,
            projectId: input.projectId ?? null,
            permissions: input.projectId ? input.permissions : [],
            name: input.name,
            keyPrefix,
            hashedKey,
            role: input.role,
            serviceUserId: serviceUser.id,
            createdByUserId: ctx.user.id,
          },
          select: { id: true },
        });
      });

      return { id: created.id, key: rawKey };
    }),

  revoke: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const apiKey = await ctx.prisma.apiKey.findUniqueOrThrow({ where: { id: input.id } });
      if (apiKey.projectId) await requireProjectAccess(ctx, apiKey.projectId, "ADMIN");
      else requireOrgRole(ctx, apiKey.organizationId, "ADMIN");
      await ctx.prisma.$transaction(async tx => {
        if (apiKey.projectId) await lockProjectAdministrator(tx, apiKey.projectId, apiKey.organizationId, ctx.user.id);
        else await requireLiveKeyAdmin(tx, apiKey.organizationId, ctx.user.id, true);
        await tx.apiKey.update({ where: { id: input.id }, data: { revokedAt: new Date() } });
      });
    }),
});
