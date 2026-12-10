import { hasProjectAdministration, lockProjectAdministrator } from "../services/projectAdministration.js";
import { z } from "@vaettir/core/dist/validation.js";
import { TRPCError } from "@trpc/server";
import { Prisma } from "@vaettir/db";
import {
  router,
  protectedProcedure,
  requireOrgRole,
  requireProjectAccess,
} from "../trpc.js";
import {
  RepositoryProvider,
  validateRepositoryLocation,
} from "../services/projectRepository.js";
import { experienceProfileSchema } from "@vaettir/core";
import {
  qualityProfileRecord,
  readQualityExperience,
} from "../services/qualityExperienceProfile.js";
import { newProjectCaseKeySchema, projectCaseKeySave, readProjectCaseIdentity, saveProjectCaseKey } from "../services/projectCaseKeys.js";
import { authorizeProjectDeletion, deleteReviewedProject, previewProjectDeletion } from "../services/projectDeletion.js";

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") || "project"
  );
}

const qualityProfileSchema = z
  .object({
    objective: z.string().max(1000).default(""),
    systemScope: z
      .enum(["SOFTWARE", "HARDWARE", "BOTH", "PROCESS"])
      .default("SOFTWARE"),
    softwareTypes: z.array(z.string()).max(20).default([]),
    hardwareTypes: z.array(z.string()).max(20).default([]),
    testEnvironments: z.array(z.string()).max(20).default([]),
    qualityObjectives: z.array(z.string()).max(20).default([]),
    complianceNeeds: z.array(z.string()).max(30).default([]),
    regulatoryNeeds: z.array(z.string()).max(30).default([]),
    executionSources: z.array(z.string()).max(20).default([]),
    experience: experienceProfileSchema.optional(),
  })
  .passthrough();

// Old clients may update only familiar fields. They cannot mutate the approved
// experience through this route or erase future fields by round-tripping JSON.
// Zod 4 applies defaults even inside partial objects. PATCH fields must have no
// defaults so omission cannot erase a customer's existing context.
const qualityProfileUpdateSchema = z.object({
  objective: qualityProfileSchema.shape.objective.removeDefault(),
  systemScope: qualityProfileSchema.shape.systemScope.removeDefault(),
  softwareTypes: qualityProfileSchema.shape.softwareTypes.removeDefault(),
  hardwareTypes: qualityProfileSchema.shape.hardwareTypes.removeDefault(),
  testEnvironments: qualityProfileSchema.shape.testEnvironments.removeDefault(),
  qualityObjectives: qualityProfileSchema.shape.qualityObjectives.removeDefault(),
  complianceNeeds: qualityProfileSchema.shape.complianceNeeds.removeDefault(),
  regulatoryNeeds: qualityProfileSchema.shape.regulatoryNeeds.removeDefault(),
  executionSources: qualityProfileSchema.shape.executionSources.removeDefault(),
})
  .partial()
  .strict();
const caseKeySchema = newProjectCaseKeySchema;
function caseKeyActor(ctx: { authenticatedClerkSubject?: string | null }) {
  if (!ctx.authenticatedClerkSubject) throw new TRPCError({ code: "FORBIDDEN", message: "A current signed-in actor is required for case identity." });
  return { clerkActorId: ctx.authenticatedClerkSubject };
}

export const projectRouter = router({
  administrators: protectedProcedure.input(z.object({ projectId: z.string() })).query(async ({ ctx, input }) => {
    const { project } = await requireProjectAccess(ctx, input.projectId, "ADMIN");
    return ctx.prisma.$transaction(async tx => {
      await lockProjectAdministrator(tx, project.id, project.organizationId, ctx.user.id);
      const members = await tx.membership.findMany({ where: { organizationId: project.organizationId }, include: { user: { select: { name: true, email: true, apiKeyIdentity: { select: { id: true } } } }, projectAdministrators: { where: { projectId: project.id } } }, orderBy: { createdAt: "asc" } });
      return members.filter(m => !m.user.apiKeyIdentity).map(m => ({ id: m.id, name: m.user.name ?? m.user.email, role: m.role, seatType: m.seatType, projectAdmin: m.projectAdministrators.length > 0 }));
    });
  }),
  setAdministrator: protectedProcedure.input(z.object({ projectId: z.string(), membershipId: z.string(), enabled: z.boolean() }).strict()).mutation(async ({ ctx, input }) => {
    const { project } = await requireProjectAccess(ctx, input.projectId, "ADMIN");
    if (!ctx.authenticatedClerkSubject || ctx.authenticatedApiKeyId) throw new TRPCError({ code: "FORBIDDEN" });
    return ctx.prisma.$transaction(async tx => {
      await lockProjectAdministrator(tx, project.id, project.organizationId, ctx.user.id);
      const target = await tx.membership.findFirst({ where: { id: input.membershipId, organizationId: project.organizationId }, include: { user: { select: { apiKeyIdentity: { select: { id: true } } } } } });
      if (!target || target.user.apiKeyIdentity || target.role !== "EDITOR" || target.seatType !== "FULL") throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a full-seat Editor in this account." });
      if (input.enabled) await tx.projectAdministrator.upsert({ where: { projectId_membershipId: { projectId: project.id, membershipId: target.id } }, create: { projectId: project.id, organizationId: project.organizationId, membershipId: target.id, grantedById: ctx.user.id }, update: {} });
      else await tx.projectAdministrator.deleteMany({ where: { projectId: project.id, membershipId: target.id } });
      await tx.auditLog.create({ data: { organizationId: project.organizationId, projectId: project.id, actorId: ctx.user.id, summary: input.enabled ? "Assigned project admin" : "Removed project admin", action: input.enabled ? "CREATE" : "DELETE", entityType: "ProjectAdministrator", entityId: target.id, metadata: { enabled: input.enabled } } });
      return { saved: true };
    });
  }),
  caseIdentity: protectedProcedure
    .input(z.object({ projectId: z.string(), expectedClerkActorId: z.string().min(1).max(200).optional() }).strict())
    .query(async ({ ctx, input }) => {
      await requireProjectAccess(ctx, input.projectId);
      const authorized = caseKeyActor(ctx);
      if (input.expectedClerkActorId !== undefined && input.expectedClerkActorId !== authorized.clerkActorId)
        throw new TRPCError({ code: "FORBIDDEN", message: "Restore the original account before reading its case identity." });
      return readProjectCaseIdentity(ctx.prisma, ctx.user.id, input.projectId, authorized);
    }),
  saveCaseKey: protectedProcedure
    .input(projectCaseKeySave)
    .mutation(async ({ ctx, input }) => {
      // No fallback from the old bare-key writer: original UUID/revision/org/
      // independently authenticated actor pins are mandatory, including recovery.
      await requireProjectAccess(ctx, input.projectId, "ADMIN");
      return saveProjectCaseKey(ctx.prisma, ctx.user.id, input, caseKeyActor(ctx));
    }),
  experience: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      const { project } = await requireProjectAccess(ctx, input.projectId);
      const row = await ctx.prisma.project.findUnique({
        where: { id: project.id },
        select: { organizationId: true, qualityProfile: true },
      });
      if (!row)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Project not found",
        });
      requireOrgRole(ctx, row.organizationId);
      return readQualityExperience(row.qualityProfile);
    }),
  saveExperience: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string(),
          expectedProfileHash: z.string().regex(/^[a-f0-9]{64}$/),
          experience: experienceProfileSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const { project, membership } = await requireProjectAccess(
        ctx,
        input.projectId,
        "EDITOR",
      );
      if (membership.seatType !== "FULL")
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "A full editor seat is required.",
        });
      const row = await ctx.prisma.project.findUnique({
        where: { id: project.id },
        select: { organizationId: true, qualityProfile: true },
      });
      if (!row)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Project not found",
        });
      requireOrgRole(ctx, row.organizationId, "EDITOR");
      const current = readQualityExperience(row.qualityProfile);
      if (current.profileHash !== input.expectedProfileHash)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Project context changed. Refresh and review before saving.",
        });
      const qualityProfile = {
        ...qualityProfileRecord(row.qualityProfile),
        experience: input.experience,
      } as Prisma.InputJsonObject;
      const written = await ctx.prisma.project.updateMany({
        where: {
          id: project.id,
          organizationId: row.organizationId,
          qualityProfile: {
            equals: row.qualityProfile as Prisma.InputJsonValue,
          },
        },
        data: { qualityProfile },
      });
      if (!written.count)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Project context changed. Refresh and review before saving.",
        });
      return readQualityExperience(qualityProfile);
    }),
  repositories: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      await requireProjectAccess(ctx, input.projectId);
      const rows = await ctx.prisma.projectRepository.findMany({
        where: { projectId: input.projectId },
        orderBy: { createdAt: "asc" },
        include: {
          connection: { select: { status: true, tokenExpiresAt: true } },
        },
      });
      return rows.map(({ connection, ...row }) => ({
        ...row,
        accessVerified:
          connection?.status === "VERIFIED" &&
          !!connection.tokenExpiresAt &&
          connection.tokenExpiresAt.getTime() > Date.now() + 30000,
      }));
    }),
  addRepository: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        provider: RepositoryProvider,
        url: z.string().max(1000),
        revision: z.string().trim().max(200).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { membership } = await requireProjectAccess(
        ctx,
        input.projectId,
        "EDITOR",
      );
      if (membership.seatType !== "FULL")
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "A full editor seat is required.",
        });
      let url: string;
      try {
        url = validateRepositoryLocation(input.provider, input.url);
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            error instanceof Error ? error.message : "Invalid repository URL",
        });
      }
      // Register metadata only: never fetch source, validate credentials, or replace the legacy primary repository.
      return ctx.prisma.projectRepository.upsert({
        where: {
          projectId_provider_url: {
            projectId: input.projectId,
            provider: input.provider,
            url,
          },
        },
        create: {
          projectId: input.projectId,
          provider: input.provider,
          url,
          revision: input.revision || null,
        },
        update: {},
      });
    }),
  list: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .output(
      z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          slug: z.string(),
          repoUrl: z.string().nullable(),
          createdAt: z.date(),
        }),
      ),
    )
    .query(({ ctx, input }) => {
      requireOrgRole(ctx, input.organizationId);
      return ctx.prisma.project.findMany({
        where: { organizationId: input.organizationId },
        orderBy: { createdAt: "desc" },
      });
    }),

  create: protectedProcedure
    .input(
      z.object({
        organizationId: z.string(),
        name: z.string().min(1),
        caseKey: caseKeySchema.optional(),
        repoUrl: z.string().optional(),
        defaultBranch: z.string().default("main"),
        qualityProfile: qualityProfileSchema.prefault({}),
      }),
    )
    .output(z.object({ id: z.string(), name: z.string(), slug: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const membership = requireOrgRole(ctx, input.organizationId, "ADMIN");
      if (membership.seatType !== "FULL")
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "A full editor seat is required.",
        });

      const baseSlug = slugify(input.name);
      let slug = baseSlug;
      let suffix = 1;
      while (
        await ctx.prisma.project.findUnique({
          where: {
            organizationId_slug: { organizationId: input.organizationId, slug },
          },
        })
      ) {
        slug = `${baseSlug}-${++suffix}`;
      }

      return ctx.prisma.project.create({
        data: {
          organizationId: input.organizationId,
          name: input.name,
          caseKey: input.caseKey,
          slug,
          repoUrl: input.repoUrl,
          defaultBranch: input.defaultBranch,
          qualityProfile: input.qualityProfile as Prisma.InputJsonObject,
        },
        select: { id: true, name: true, slug: true },
      });
    }),

  byId: protectedProcedure
    .input(z.object({ id: z.string() }))
    .output(
      z.object({
        id: z.string(),
        organizationId: z.string(),
        name: z.string(),
        slug: z.string(),
        repoUrl: z.string().nullable(),
        defaultBranch: z.string(),
        pagerdutyServiceId: z.string().nullable(),
        datadogProjectTag: z.string().nullable(),
        qualityProfile: qualityProfileSchema,
        canAdmin: z.boolean(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await ctx.prisma.project.findUnique({
        where: { id: input.id },
      });
      if (!project)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Project not found",
        });
      requireOrgRole(ctx, project.organizationId);
      const member = await ctx.prisma.membership.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: project.organizationId, userId: ctx.user.id } } });
      return {
        ...project,
        canAdmin: await hasProjectAdministration(ctx.prisma, project.id, member),
        qualityProfile: qualityProfileSchema.parse(project.qualityProfile),
      };
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1),
        repoUrl: z.string().optional(),
        defaultBranch: z.string().min(1),
        // P9-04: undefined = leave unchanged; "" (or whitespace) explicitly
        // clears it to null, never to an empty string - this column is
        // @unique, and two projects both storing "" would collide on the
        // very first project that ever clears it.
        pagerdutyServiceId: z.string().optional(),
        // Same undefined/""-clears-to-null convention; unique per-org only
        // (see the schema comment on Project.datadogProjectTag).
        datadogProjectTag: z.string().optional(),
        qualityProfile: qualityProfileUpdateSchema.optional(),
      }),
    )
    .output(z.object({ id: z.string(), name: z.string(), slug: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.prisma.project.findUnique({
        where: { id: input.id },
        select: { organizationId: true, qualityProfile: true },
      });
      if (!existing)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Project not found",
        });
      const { membership } = await requireProjectAccess(ctx, input.id, "ADMIN");
      if (membership.seatType !== "FULL") throw new TRPCError({ code: "FORBIDDEN", message: "A full project admin seat is required." });
      try {
        if (input.qualityProfile !== undefined) {
          const qualityProfile = {
            ...qualityProfileRecord(existing.qualityProfile),
            ...input.qualityProfile,
          } as Prisma.InputJsonObject;
          const written = await ctx.prisma.project.updateMany({
            where: {
              id: input.id,
              organizationId: existing.organizationId,
              qualityProfile: {
                equals: existing.qualityProfile as Prisma.InputJsonValue,
              },
            },
            data: {
              name: input.name,
              repoUrl: input.repoUrl,
              defaultBranch: input.defaultBranch,
              pagerdutyServiceId:
                input.pagerdutyServiceId === undefined
                  ? undefined
                  : input.pagerdutyServiceId.trim() || null,
              datadogProjectTag:
                input.datadogProjectTag === undefined
                  ? undefined
                  : input.datadogProjectTag.trim() || null,
              qualityProfile,
            },
          });
          if (!written.count)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Project context changed. Refresh and review before saving.",
            });
          const updated = await ctx.prisma.project.findUnique({
            where: { id: input.id },
            select: { id: true, name: true, slug: true },
          });
          if (!updated)
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Project not found",
            });
          return updated;
        }
        return await ctx.prisma.project.update({
          where: { id: input.id },
          data: {
            name: input.name,
            repoUrl: input.repoUrl,
            defaultBranch: input.defaultBranch,
            pagerdutyServiceId:
              input.pagerdutyServiceId === undefined
                ? undefined
                : input.pagerdutyServiceId.trim() || null,
            datadogProjectTag:
              input.datadogProjectTag === undefined
                ? undefined
                : input.datadogProjectTag.trim() || null,
            qualityProfile: input.qualityProfile,
          },
          select: { id: true, name: true, slug: true },
        });
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2025"
        ) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Project not found",
          });
        }
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2002"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Another project is already configured with that PagerDuty service ID or Datadog project tag.",
          });
        }
        throw e;
      }
    }),

  deletionPreview: protectedProcedure
    .input(z.object({ id: z.string() }).strict())
    .query(async ({ ctx, input }) => {
      const { project } = await requireProjectAccess(ctx, input.id, "ADMIN");
      if (!ctx.authenticatedClerkSubject) throw new TRPCError({ code: "FORBIDDEN", message: "Sign in to review project deletion." });
      await authorizeProjectDeletion(ctx.prisma, { id: ctx.user.id, clerkSubject: ctx.authenticatedClerkSubject, workspaceOrganizationId: ctx.workspaceOrganizationId }, project.organizationId);
      return previewProjectDeletion(ctx.prisma, input.id);
    }),
  deleteReviewed: protectedProcedure
    .input(z.object({ id: z.string(), organizationId: z.string(), expectedName: z.string().min(1).max(500),
      previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/), includeContents: z.boolean(), requestId: z.string().uuid() }).strict())
    .mutation(async ({ ctx, input }) => {
      if (!ctx.authenticatedClerkSubject) throw new TRPCError({ code: "FORBIDDEN", message: "Sign in to confirm project deletion." });
      return deleteReviewedProject(ctx.prisma, { id: ctx.user.id, clerkSubject: ctx.authenticatedClerkSubject, workspaceOrganizationId: ctx.workspaceOrganizationId }, input);
    }),

  // Legacy clients remain ADMIN+ and cannot silently cascade project contents.
  // The reviewed workflow above owns explicit contents removal. Every child relation
  // (test cases, test plans, requirements, releases, test runs, reverse-
  // engineer jobs) is RESTRICT, not CASCADE -- deleting a project with any
  // content in it is a deliberate no-op with a clear message, not a silent
  // wipe of everything under it. Delete the content first.
  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.prisma.project.findUnique({
        where: { id: input.id },
        select: { organizationId: true },
      });
      if (!existing)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Project not found",
        });
      requireOrgRole(ctx, existing.organizationId, "ADMIN");
      try {
        await ctx.prisma.project.delete({ where: { id: input.id } });
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2025"
        ) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Project not found",
          });
        }
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2003"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This project still has test cases, test plans, requirements, or other content. Delete those first.",
          });
        }
        throw e;
      }
    }),
});
