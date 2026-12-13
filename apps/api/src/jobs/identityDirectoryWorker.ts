import { prisma } from "@vaettir/db";
import { clerkClient } from "../clerk.js";
import { reconcileIdentityDirectory } from "../services/identityDirectoryReconcile.js";
import { createSafeSchedulerRunner } from "./safeSchedulerRunner.js";
import { recordHeartbeat } from "../services/heartbeat.js";

export const DIRECTORY_SYNC_INTERVAL_MS = 5 * 60 * 1000;
export function directorySyncOrganizations() {
  return [...new Set((process.env.VAETTIR_IDENTITY_LOCAL_RULES_ORGANIZATIONS ?? "").split(",").map(value=>value.trim()).filter(Boolean))];
}
export async function runIdentityDirectorySync() {
  const organizations = directorySyncOrganizations();
  if (!organizations.length) return;
  const instanceId = process.env.VAETTIR_IDENTITY_PROVIDER_INSTANCE;
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!instanceId || !secretKey) throw new Error("Directory provider configuration is unavailable.");
  const connections = await prisma.identityDirectoryConnection.findMany({where:{enabled:true,organizationId:{in:organizations}},select:{id:true},orderBy:{id:"asc"},take:51});
  if(connections.length>50) throw new Error("Directory sync requires a larger reviewed batch.");
  for(const connection of connections) {
    try { await reconcileIdentityDirectory(prisma,connection.id,{instanceId,secretKey,provider:clerkClient}); }
    catch { await prisma.identityDirectoryConnection.updateMany({where:{id:connection.id},data:{lastSyncError:"Provider sync unavailable. Saved access expires without a fresh successful read."}}); }
  }
}
export function startIdentityDirectoryWorker() {
  const tick=createSafeSchedulerRunner("identity-directory",async()=>{recordHeartbeat("identityDirectoryWorker");await runIdentityDirectorySync();});
  void tick();const timer=setInterval(()=>void tick(),DIRECTORY_SYNC_INTERVAL_MS);timer.unref();return()=>clearInterval(timer);
}
