import { Prisma } from "@vaettir/db";
import { TRPCError } from "@trpc/server";
import { z } from "@vaettir/core/dist/validation.js";
import { protectedProcedure, requireProjectAccess, router } from "../trpc.js";
import { lockProjectAdministrator } from "../services/projectAdministration.js";

const kind = z.enum(["atlassian", "repository", "drive", "ticket"]);
const scope = z.object({ projectId: z.string() });
export const projectConnectionsRouter = router({
  list: protectedProcedure.input(scope).query(async ({ ctx, input }) => {
    const { project } = await requireProjectAccess(
      ctx,
      input.projectId,
      "ADMIN",
    );
    return ctx.prisma.$transaction(async (tx) => {
      await lockProjectAdministrator(
        tx,
        project.id,
        project.organizationId,
        ctx.user.id,
      );
      const where = {
        projectId: project.id,
        organizationId: project.organizationId,
      };
      const [atlassian, repository, drive, ticket] = await Promise.all([
        tx.atlassianOAuthConnection.findMany({
          where,
          select: { id: true, status: true, product: true },
          take: 100,
        }),
        tx.repositoryConnection.findMany({
          where,
          select: { id: true, status: true, provider: true },
          take: 100,
        }),
        tx.driveSourceConnection.findMany({
          where,
          select: { id: true, status: true },
          take: 100,
        }),
        tx.ticketSourceConnection.findMany({
          where: { ...where, oauthConnectionId: null },
          select: { id: true, status: true, provider: true },
          take: 100,
        }),
      ]);
      return [
        ...atlassian.map((row) => ({
          id: row.id,
          status: row.status,
          provider: row.product,
          kind: "atlassian" as const,
        })),
        ...repository.map((row) => ({ ...row, kind: "repository" as const })),
        ...drive.map((row) => ({
          ...row,
          provider: "Google Drive",
          kind: "drive" as const,
        })),
        ...ticket.map((row) => ({ ...row, kind: "ticket" as const })),
      ];
    });
  }),
  disconnect: protectedProcedure
    .input(
      scope
        .extend({ kind, id: z.string(), confirmed: z.literal(true) })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const { project } = await requireProjectAccess(
        ctx,
        input.projectId,
        "ADMIN",
      );
      if (!ctx.authenticatedClerkSubject || ctx.authenticatedApiKeyId)
        throw new TRPCError({ code: "FORBIDDEN" });
      return ctx.prisma.$transaction(async (tx) => {
        await lockProjectAdministrator(
          tx,
          project.id,
          project.organizationId,
          ctx.user.id,
        );
        const where = {
          id: input.id,
          projectId: project.id,
          organizationId: project.organizationId,
        };
        const row =
          input.kind === "atlassian"
            ? await tx.atlassianOAuthConnection.findFirst({
                where,
                select: { id: true, status: true },
              })
            : input.kind === "repository"
              ? await tx.repositoryConnection.findFirst({
                  where,
                  select: { id: true, status: true },
                })
              : input.kind === "drive"
                ? await tx.driveSourceConnection.findFirst({
                    where,
                    select: { id: true, status: true },
                  })
                : await tx.ticketSourceConnection.findFirst({
                    where: { ...where, oauthConnectionId: null },
                    select: { id: true, status: true },
                  });
        if (!row) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          ![
            "VERIFIED",
            "EXPIRED",
            "DISCONNECTED",
            "FAILED",
            "DENIED",
            "REJECTED",
          ].includes(row.status)
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Wait for the connection operation to finish before disconnecting.",
          });
        const data = {
          status: "DISCONNECTED",
          encryptedToken: Prisma.DbNull,
          tokenExpiresAt: null,
        };
        if (input.kind === "atlassian") {
          await tx.atlassianOAuthConnection.update({
            where: { id: row.id },
            data: {
              ...data,
              encryptedState: Prisma.DbNull,
              operationId: null,
              version: { increment: 1 },
            },
          });
          await tx.ticketSourceConnection.updateMany({
            where: { oauthConnectionId: row.id, projectId: project.id },
            data: { ...data, version: { increment: 1 } },
          });
        } else if (input.kind === "repository") {
          await tx.repositoryConnection.update({
            where: { id: row.id },
            data: {
              ...data,
              encryptedVerifier: Prisma.DbNull,
              catalog: Prisma.DbNull,
              catalogAt: null,
              verifiedAt: null,
            },
          });
          await tx.projectRepository.updateMany({
            where: { connectionId: row.id, projectId: project.id },
            data: { connectionId: null, verifiedAt: null },
          });
        } else if (input.kind === "drive") {
          await tx.driveSourceConnection.update({
            where: { id: row.id },
            data: {
              ...data,
              encryptedVerifier: Prisma.DbNull,
              version: { increment: 1 },
            },
          });
        } else
          await tx.ticketSourceConnection.update({
            where: { id: row.id },
            data: { ...data, version: { increment: 1 } },
          });
        await tx.auditLog.create({
          data: {
            organizationId: project.organizationId,
            projectId: project.id,
            actorId: ctx.user.id,
            entityType: "ProjectConnection",
            entityId: row.id,
            action: "UPDATE",
            summary: "Disconnected project access",
            metadata: { kind: input.kind, providerRevocationRequired: true },
          },
        });
        return { disconnected: true, providerRevocationRequired: true };
      });
    }),
});
