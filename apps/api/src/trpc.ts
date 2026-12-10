import { authorizeProjectIntegration, isProjectIntegrationManagement } from "./services/projectIntegrationAdministration.js";
import { hasProjectAdministration, projectKeyAllows } from "./services/projectAdministration.js";
import { TRPCError, initTRPC } from "@trpc/server";
import type { CreateFastifyContextOptions } from "@trpc/server/adapters/fastify";
import { prisma, type OrgRole } from "@vaettir/db";
import { verifyClerkSessionToken, getOrCreateLocalUser } from "./clerk.js";
import { hashApiKey, looksLikeApiKey } from "./services/apiKeyAuth.js";
import { publicTrpcErrorShape } from "./publicErrors.js";
import { requestWorkspaceOrganization, requestWorkspaceHost } from "./services/workspaceDomainIngress.js";
import { reportPrivilegedAccessDenied, type SecurityEventLogger } from "./services/securityEvents.js";

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice("Bearer ".length).trim() || null;
}

// A CI service token (P1-05) resolves to its backing service User exactly
// like a human session resolves to theirs -- from here on, every
// protectedProcedure/requireOrgRole/audit-column call treats it identically.
async function resolveApiKeyUser(rawKey: string) {
  const apiKey = await prisma.apiKey.findUnique({ where: { hashedKey: hashApiKey(rawKey) } });
  if (!apiKey || apiKey.revokedAt || apiKey.role === "OWNER" || (!!apiKey.projectId !== rawKey.startsWith("vtp_"))) return null;
  // Best-effort last-used tracking; never let it block or fail the request.
  prisma.apiKey.update({ where: { id: apiKey.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  const user = await prisma.user.findUnique({ where: { id: apiKey.serviceUserId }, include: { memberships: true } });
  return user ? { user: { ...user, memberships: user.memberships.filter(m => m.organizationId === apiKey.organizationId).map(m => ({ ...m, role: ROLE_RANK[m.role] > ROLE_RANK[apiKey.role] ? apiKey.role : m.role })) }, apiKeyId: apiKey.id, projectId: apiKey.projectId, permissions: apiKey.permissions } : null;
}

// The staff plane is a SEPARATE identity from tenant users: cross-org support
// access authorized by a single shared secret (STAFF_ADMIN_TOKEN), never an
// OWNER membership grafted onto a customer's org. The Skald & Stone Adminhelper
// Worker holds the token and forwards the Access-authenticated staff email as
// X-Staff-Actor for the audit trail. When the env secret is unset the plane is
// disabled outright.
function resolveStaff(headers: CreateFastifyContextOptions["req"]["headers"]): { actor: string } | null {
  const expected = process.env.STAFF_ADMIN_TOKEN;
  const provided = headers["x-staff-token"];
  if (!expected || typeof provided !== "string" || provided.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  const actor = headers["x-staff-actor"];
  return { actor: typeof actor === "string" && actor ? actor : "unknown" };
}

export async function createContext({ req }: CreateFastifyContextOptions) {
  const workspaceOrganizationId = requestWorkspaceOrganization(req);
  const workspaceHost = requestWorkspaceHost(req);
  const token = extractBearerToken(req.headers.authorization);
  // Preserve the independently verified transport subject, not a native row's
  // current mapping. API keys deliberately do not acquire human-session proof.
  let authenticatedClerkSubject: string | null = null;
  let authenticatedApiKeyId: string | null = null;
  let apiKeyProjectId: string | null = null;
  let apiKeyPermissions: string[] = [];

  const user = !token
    ? null
    : looksLikeApiKey(token)
      ? await resolveApiKeyUser(token).then((resolved) => {
          if (!resolved) return null;
          authenticatedApiKeyId = resolved.apiKeyId;
          apiKeyProjectId = resolved.projectId ?? null;
          apiKeyPermissions = resolved.permissions ?? [];
          return resolved.user;
        })
      : await (workspaceHost
          ? verifyClerkSessionToken(token, [`https://${workspaceHost}`])
          : verifyClerkSessionToken(token)).then((clerkUserId) =>
          clerkUserId
            ? getOrCreateLocalUser(clerkUserId).then(async (u) => {
                const current = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, include: { memberships: true } });
                // Verified-email recovery can remap this native row between
                // mirroring and rereading. Never replace the verified JWT subject.
                if (current.clerkUserId !== clerkUserId) return null;
                authenticatedClerkSubject = clerkUserId;
                return current;
              })
            : null,
        );

  return {
    prisma,
    user: user && workspaceOrganizationId
      ? { ...user, memberships: user.memberships.filter(m => m.organizationId === workspaceOrganizationId) }
      : user,
    workspaceOrganizationId,
    authenticatedClerkSubject,
    authenticatedApiKeyId,
    apiKeyProjectId,
    apiKeyPermissions,
    staff: resolveStaff(req.headers),
    securityLogger: req.log as SecurityEventLogger,
    staffAttempt: {
      tokenConfigured: Boolean(process.env.STAFF_ADMIN_TOKEN),
      tokenPresented: typeof req.headers["x-staff-token"] === "string",
      actorHeaderPresented: typeof req.headers["x-staff-actor"] === "string",
    },
  };
}

// Existing internal callers/fixtures may omit transport provenance. New
// human-session-only endpoints must refuse absence; never infer it from user.
export type Context = Omit<Awaited<ReturnType<typeof createContext>>, "authenticatedClerkSubject" | "authenticatedApiKeyId" | "workspaceOrganizationId" | "apiKeyProjectId" | "apiKeyPermissions"> & {
  apiKeyProjectId?: string | null;
  apiKeyPermissions?: string[];
  authenticatedClerkSubject?: string | null;
  authenticatedApiKeyId?: string | null;
  workspaceOrganizationId?: string | null;
};

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    return publicTrpcErrorShape(error.code, shape);
  },
});

export const router = t.router;
export const publicProcedure = t.procedure.use(({ ctx, next }) => {
  if (ctx.workspaceOrganizationId) throw new TRPCError({ code: "FORBIDDEN" });
  return next({ ctx });
});

// Requires a valid Clerk session; does not by itself check org/project
// membership -- see requireProjectAccess for that. Every router handling
// org-scoped data should build on this, not publicProcedure (P1-02).
export const protectedProcedure = t.procedure.use(async ({ ctx, next, path, getRawInput }) => {
  if (ctx.apiKeyProjectId && !projectKeyAllows(ctx.apiKeyPermissions ?? [], path))
    throw new TRPCError({ code: "FORBIDDEN", message: "This project key does not permit this operation." });
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  if (ctx.workspaceOrganizationId && !ctx.user.memberships.some(m => m.organizationId === ctx.workspaceOrganizationId))
    throw new TRPCError({ code: "FORBIDDEN", message: "Not a member of this workspace." });
  if (isProjectIntegrationManagement(path)) await authorizeProjectIntegration(ctx, path, await getRawInput());
  return next({ ctx: { ...ctx, user: ctx.user } });
});

// Cross-org staff support access for the admin PORTAL (grok-adminhelper
// Worker), which authenticates with X-Staff-Token and is not a Clerk user -
// deliberately distinct from the Clerk-email-gated `staffProcedure` below,
// which serves staff humans signed into the product itself. Calls are audited
// at the Adminhelper layer via the forwarded X-Staff-Actor.
export const staffTokenProcedure = t.procedure.use(({ ctx, next }) => {
  if (ctx.workspaceOrganizationId) throw new TRPCError({ code: "FORBIDDEN" });
  if (!ctx.staff) {
    reportPrivilegedAccessDenied(ctx.securityLogger, {
      surface: "staff_token",
      reason: ctx.staffAttempt?.tokenConfigured ? "staff_token_missing_or_invalid" : "staff_token_disabled",
      tokenPresented: ctx.staffAttempt?.tokenPresented ?? false,
      actorHeaderPresented: ctx.staffAttempt?.actorHeaderPresented ?? false,
    });
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Staff access token required" });
  }
  return next({ ctx: { ...ctx, staff: ctx.staff } });
});

const ROLE_RANK: Record<OrgRole, number> = {
  VIEWER: 0,
  COMPLIANCE_AUDITOR: 1,
  EDITOR: 2,
  ADMIN: 3,
  OWNER: 4,
};

/**
 * Enforces that the current session user belongs to `organizationId` at or
 * above `minRole`. The building block both requireProjectAccess and any
 * org-level router (settings, seats, billing) should use.
 */
export function requireOrgRole(
  ctx: { user: NonNullable<Context["user"]>; workspaceOrganizationId?: string | null; apiKeyProjectId?: string | null },
  organizationId: string,
  minRole: OrgRole = "VIEWER",
) {
  if (ctx.apiKeyProjectId) throw new TRPCError({ code: "FORBIDDEN", message: "A project key cannot access account settings." });
  if (ctx.workspaceOrganizationId && ctx.workspaceOrganizationId !== organizationId)
    throw new TRPCError({ code: "FORBIDDEN", message: "This address belongs to a different workspace." });
  const membership = ctx.user.memberships.find((m) => m.organizationId === organizationId);
  if (!membership || ROLE_RANK[membership.role] < ROLE_RANK[minRole]) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Not a member of this organization" });
  }
  return membership;
}

// P13-05: a suspended org's members are rejected here regardless of role -
// even an OWNER can't work around a staff suspension through the customer-
// facing surface. Deliberately a separate check from requireOrgRole rather
// than folded into it, since staffProcedure's own admin mutations (the ONLY
// way to actually lift a suspension) must stay reachable on a suspended org -
// requireProjectAccess calls this, staffProcedure never does.
export async function requireNotSuspended(db: typeof prisma, organizationId: string) {
  const org = await db.organization.findUnique({ where: { id: organizationId }, select: { suspendedAt: true } });
  if (org?.suspendedAt) {
    throw new TRPCError({ code: "FORBIDDEN", message: "This organization has been suspended. Contact support." });
  }
}

/**
 * Enforces that the current session user belongs to the organization that
 * owns `projectId`, at or above `minRole`. This is what makes org/project
 * scoping real (P1-06) instead of trusting a client-supplied projectId --
 * every router resolving a project must call this before touching data.
 */
export async function requireProjectAccess(
  ctx: { prisma: typeof prisma; user: NonNullable<Context["user"]>; workspaceOrganizationId?: string | null; apiKeyProjectId?: string | null },
  projectId: string,
  minRole: OrgRole = "VIEWER",
) {
  const project = await ctx.prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, organizationId: true },
  });
  if (!project) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  }

  if (ctx.apiKeyProjectId && ctx.apiKeyProjectId !== projectId)
    throw new TRPCError({ code: "FORBIDDEN", message: "This key belongs to another project." });
  const membership = requireOrgRole({ ...ctx, apiKeyProjectId: null }, project.organizationId);
  let effectiveRole = membership.role;
  if (minRole === "ADMIN" && membership.role === "EDITOR" && await hasProjectAdministration(ctx.prisma, projectId, membership)) effectiveRole = "ADMIN";
  if (ROLE_RANK[effectiveRole] < ROLE_RANK[minRole]) throw new TRPCError({ code: "FORBIDDEN", message: "Project access required." });
  await requireNotSuspended(ctx.prisma, project.organizationId);
  return { project, membership: { ...membership, role: effectiveRole } };
}

// P13-01: owner/staff auth gate. Deliberately independent of any Membership --
// a customer OWNER in their own org must not get access here, and a Skald
// & Stone staff member shouldn't need a Membership in every customer org
// just to look one up. Gated on the user's real Clerk-verified email
// (never client-suppliable), matched against an exact allowlist. A domain
// match is intentionally insufficient: public sign-up means another address
// at the company domain must not silently inherit cross-organization access.
// Keep the old STAFF_EMAIL_ALLOWLIST name as a deployment-compatible fallback,
// but the default and preferred variable grant only James full product access.
const DEFAULT_FULL_ACCESS_EMAIL = "james@skaldandstone.com";

function fullAccessEmailAllowlist() {
  const configured = process.env.FULL_ACCESS_EMAIL_ALLOWLIST?.trim()
    || process.env.STAFF_EMAIL_ALLOWLIST?.trim()
    || DEFAULT_FULL_ACCESS_EMAIL;
  return new Set(
    configured
      .split(",")
      .map((e: string) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isStaffEmail(email: string): boolean {
  return fullAccessEmailAllowlist().has(email.trim().toLowerCase());
}

export const staffProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (ctx.workspaceOrganizationId) throw new TRPCError({ code: "FORBIDDEN" });
  if (!isStaffEmail(ctx.user.email)) {
    reportPrivilegedAccessDenied(ctx.securityLogger, {
      surface: "staff_email",
      reason: "email_not_allowlisted",
    });
    throw new TRPCError({ code: "FORBIDDEN", message: "Staff access required" });
  }
  return next({ ctx });
});

// SSE-181 (live-app test generation): a real gap deliberately kept
// narrower than staffProcedure above. Server-side browser automation
// against an arbitrary caller-supplied URL is a genuinely new, unproven
// capability - it goes through the same SSRF-hardened URL guard every
// other server-side URL fetch in this codebase uses (services/urlGuard.ts),
// but "the guard held" isn't the same bar as "this is ready for every
// staff member to use against arbitrary targets." Scoped to a specific
// allowlist (defaulting to just James) rather than the whole staff domain,
// on direct instruction, until this has real usage behind it. Widening
// this to staffProcedure (or further) is a deliberate later decision, not
// a default to relax toward.
const LIVE_APP_SCAN_ALLOWLIST = new Set(
  (process.env.LIVE_APP_SCAN_ALLOWLIST ?? "james@skaldandstone.com")
    .split(",")
    .map((e: string) => e.trim().toLowerCase())
    .filter(Boolean),
);

export const liveAppScanProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!LIVE_APP_SCAN_ALLOWLIST.has(ctx.user.email.toLowerCase())) {
    reportPrivilegedAccessDenied(ctx.securityLogger, {
      surface: "live_app_scan",
      reason: "feature_not_allowlisted",
    });
    throw new TRPCError({ code: "FORBIDDEN", message: "This feature is limited to a small allowlist while it's new and unproven." });
  }
  return next({ ctx });
});
