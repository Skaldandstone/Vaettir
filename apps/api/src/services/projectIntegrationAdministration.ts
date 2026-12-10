import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Context } from "../trpc.js";
import { lockProjectAdministrator } from "./projectAdministration.js";

const management: Record<string, string[]> = {
  repositoryConnections: [
    "connectToken",
    "forgetToken",
    "begin",
    "finish",
    "renewGitlab",
    "disconnect",
    "connectSelected",
  ],
  jiraConnections: ["verify", "approve", "forget"],
  linearConnections: ["verify", "approve", "forget"],
  driveConnections: ["begin", "complete", "approve", "forget"],
  atlassianConnections: [
    "begin",
    "finish",
    "refresh",
    "selectSite",
    "approve",
    "disconnect",
  ],
};

export function isProjectIntegrationManagement(path: string) {
  const [name, action] = path.split(".");
  return !!name && !!action && (management[name]?.includes(action) ?? false);
}

// Provider callbacks resolve the saved project rather than trusting a project
// supplied alongside the authorization code. Existing actor/state checks remain.
export async function authorizeProjectIntegration(
  ctx: Context,
  path: string,
  raw: unknown,
) {
  if (!ctx.user || !ctx.authenticatedClerkSubject || ctx.authenticatedApiKeyId)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Sign in to manage connections.",
    });
  const input =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const name = path.split(".")[0];
  const where =
    typeof input.id === "string"
      ? { id: input.id }
      : typeof input.state === "string"
        ? { stateHash: createHash("sha256").update(input.state).digest("hex") }
        : null;
  const row = !where
    ? null
    : name === "repositoryConnections"
      ? await ctx.prisma.repositoryConnection.findFirst({ where })
      : name === "atlassianConnections"
        ? await ctx.prisma.atlassianOAuthConnection.findFirst({ where })
        : name === "driveConnections"
          ? await ctx.prisma.driveSourceConnection.findFirst({ where })
          : await ctx.prisma.ticketSourceConnection.findFirst({ where });
  const projectId =
    row?.projectId ??
    (typeof input.projectId === "string" ? input.projectId : null);
  if (
    !projectId ||
    (row &&
      typeof input.projectId === "string" &&
      input.projectId !== row.projectId)
  )
    throw new TRPCError({ code: "NOT_FOUND" });
  const project = await ctx.prisma.project.findUnique({
    where: { id: projectId },
    select: { organizationId: true },
  });
  if (
    !project ||
    (ctx.workspaceOrganizationId &&
      ctx.workspaceOrganizationId !== project.organizationId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  await ctx.prisma.$transaction((tx) =>
    lockProjectAdministrator(
      tx,
      projectId,
      project.organizationId,
      ctx.user!.id,
    ),
  );
}
