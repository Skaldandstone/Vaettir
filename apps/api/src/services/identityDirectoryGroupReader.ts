import { z } from "zod";

const identifier = z.string().min(1).max(512).refine(value => value.trim() === value
  && [...value].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127));
const directorySchema = z.object({ object: z.literal("directory"), id: identifier,
  enterprise_connection_id: identifier, enabled: z.literal(true), paused: z.literal(false),
  updated_at: z.number().int().nonnegative().safe() });
const groupSchema = z.object({ object: z.literal("directory_group"), id: identifier,
  updated_at: z.number().int().nonnegative().safe() });
const pageSchema = z.object({ data: z.array(z.object({ object: z.literal("directory_group_member"),
  id: identifier, user_id: identifier.nullable() })).max(500),
  cursor: z.object({ has_next_page: z.boolean(), starting_after: identifier.nullable().optional() }) });
const subjectSchema = z.object({ object: z.literal("user"), id: identifier,
  deprovisioned: z.boolean(), banned: z.boolean(), locked: z.boolean(),
  directories: z.array(z.object({ id: identifier, directory_id: identifier,
    enterprise_connection_id: identifier.nullable(), directory_enabled: z.boolean(),
    groups: z.array(z.object({ id: identifier })).max(10000),
  })).max(50),
});

export class IdentityDirectoryReadUnavailable extends Error {
  constructor() { super("Directory group evidence is unavailable. Start a fresh read."); }
}


type TransportOptions = {secretKey:string; assertCurrent:()=>Promise<void>;fetch?:typeof globalThis.fetch};
function createDirectoryTransport(options:TransportOptions) {
  if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(options.secretKey)) throw new IdentityDirectoryReadUnavailable();
  const request = options.fetch ?? globalThis.fetch;
  return async function read(path: string) {
    await options.assertCurrent();
    const response = await request(`https://api.clerk.com${path}`, {
      method: "GET", headers: { Authorization: `Bearer ${options.secretKey}`, Accept: "application/json", "Cache-Control": "no-store", "Clerk-API-Version": "2026-08-20" },
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200 || response.redirected || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new IdentityDirectoryReadUnavailable();
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 1048576) throw new IdentityDirectoryReadUnavailable();
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  };
}

/** Internal, read-only BAPI transport used by setup and reconciliation.
 * Pins and credential must come from server-owned configuration. assertCurrent
 * must recheck tenant suspension, binding revision and the caller's authorization.
 * readGroupMembers returns group evidence only: it proves neither source-specific active state,
 * all groups for a subject, current-session SSO, nor an atomic provider snapshot.
 * Never pass this result to the observation store as a complete observation.
 */
export function createIdentityDirectoryGroupReader(options: {
  directoryId: string; enterpriseConnectionId: string; secretKey: string;
  assertCurrent: () => Promise<void>;
  fetch?: typeof globalThis.fetch;
}) {
  const directoryId = identifier.parse(options.directoryId);
  const connectionId = identifier.parse(options.enterpriseConnectionId);
  if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(options.secretKey)) throw new IdentityDirectoryReadUnavailable();
  const read = createDirectoryTransport(options);
  const directoryPath = `/v1/directories/${encodeURIComponent(directoryId)}`;
  async function directory() {
    const value = directorySchema.parse(await read(directoryPath));
    if (value.id !== directoryId || value.enterprise_connection_id !== connectionId) throw new IdentityDirectoryReadUnavailable();
    return value;
  }
  return {
    async readGroups() {
      const before = await directory();
      const result: {id:string;name:string}[] = [], seen = new Set<string>(), cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if(page>=20) throw new IdentityDirectoryReadUnavailable();
        const query=new URLSearchParams({limit:"100"});if(cursor)query.set("starting_after",cursor);
        const value=z.object({data:z.array(groupSchema.extend({display_name:z.string().max(1000)})).max(100),cursor:z.object({has_next_page:z.boolean(),starting_after:identifier.nullable().optional()})}).parse(await read(`${directoryPath}/groups?${query}`));
        for(const group of value.data){if(seen.has(group.id)||result.length>=1000)throw new IdentityDirectoryReadUnavailable();seen.add(group.id);result.push({id:group.id,name:group.display_name});}
        if(!value.cursor.has_next_page)break;
        const next=value.cursor.starting_after;if(!next||!value.data.length||cursors.has(next))throw new IdentityDirectoryReadUnavailable();cursors.add(next);cursor=next;
      }
      if(JSON.stringify(before)!==JSON.stringify(await directory()))throw new IdentityDirectoryReadUnavailable();
      await options.assertCurrent();return result;
    },
    /** Explicit include_directory_data is required. The current BAPI does not
     * expose per-link active state, so positive grants require exactly one
     * enabled source. Multiple-source users fail closed; global user status
     * must never revive a grant from a deprovisioned sibling directory. */
    async readSubject(clerkSubject: string, externalSubjectId?: string) {
      try {
        identifier.parse(clerkSubject); if (externalSubjectId !== undefined) identifier.parse(externalSubjectId);
        if ([clerkSubject, directoryId].some(value => value === "." || value === "..")) throw new IdentityDirectoryReadUnavailable();
        const before = await directory();
        const user = subjectSchema.parse(await read(`/v1/users/${encodeURIComponent(clerkSubject)}?include_directory_data=true`));
        if (user.id !== clerkSubject || new Set(user.directories.map(link => link.directory_id)).size !== user.directories.length)
          throw new IdentityDirectoryReadUnavailable();
        const link = user.directories.find(item => item.directory_id === directoryId);
        if (link && ((externalSubjectId !== undefined && link.id !== externalSubjectId) || link.enterprise_connection_id !== connectionId)) throw new IdentityDirectoryReadUnavailable();
        const subjectId = externalSubjectId ?? link?.id;
        if (!subjectId) return null;
        if (user.directories.filter(item => item.directory_enabled).some(item => item.directory_id !== directoryId))
          throw new IdentityDirectoryReadUnavailable();
        const active = !!link?.directory_enabled && !user.deprovisioned && !user.banned && !user.locked;
        const groups = active ? link!.groups.map(group => group.id) : [];
        if (new Set(groups).size !== groups.length || JSON.stringify(before) !== JSON.stringify(await directory()))
          throw new IdentityDirectoryReadUnavailable();
        await options.assertCurrent();
        return { complete: true as const, active, externalSubjectId: subjectId, clerkSubject, externalGroupIds: groups };
      } catch { throw new IdentityDirectoryReadUnavailable(); }
    },
    async readGroupMembers(groupId: string) {
      try {
        identifier.parse(groupId);
        // encodeURIComponent leaves dot segments unchanged; reject them explicitly.
        if ([directoryId, groupId].some(value => value === "." || value === "..")) throw new IdentityDirectoryReadUnavailable();
        const path = `${directoryPath}/groups/${encodeURIComponent(groupId)}`;
        const before = await directory();
        const groupBefore = groupSchema.parse(await read(path));
        if (groupBefore.id !== groupId) throw new IdentityDirectoryReadUnavailable();
        const members: { externalSubjectId: string; clerkSubject: string | null }[] = [];
        const seenMembers = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let count = 0; ; count++) {
          if (count >= 100) throw new IdentityDirectoryReadUnavailable();
          const query = new URLSearchParams({ limit: "500" });
          if (cursor !== undefined) query.set("starting_after", cursor);
          const page = pageSchema.parse(await read(`${path}/members?${query}`));
          for (const member of page.data) {
            if (seenMembers.has(member.id) || members.length >= 10000) throw new IdentityDirectoryReadUnavailable();
            seenMembers.add(member.id);
            members.push({ externalSubjectId: member.id, clerkSubject: member.user_id });
          }
          if (!page.cursor.has_next_page) break;
          const next = page.cursor.starting_after;
          if (!next || !page.data.length || seenCursors.has(next)) throw new IdentityDirectoryReadUnavailable();
          seenCursors.add(next); cursor = next;
        }
        const groupAfter = groupSchema.parse(await read(path));
        const after = await directory();
        if (JSON.stringify(before) !== JSON.stringify(after) || groupAfter.id !== groupId
          || groupBefore.updated_at !== groupAfter.updated_at) throw new IdentityDirectoryReadUnavailable();
        await options.assertCurrent();
        return { directoryId, enterpriseConnectionId: connectionId, externalGroupId: groupId, members };
      } catch {
        // Never expose credentials, raw provider errors, payloads or external IDs.
        throw new IdentityDirectoryReadUnavailable();
      }
    },
  };
}

/** Return only directories belonging to the already authorized enterprise
 * connections. Instance-wide metadata never crosses a tenant response. */
export async function readIdentityDirectoryCandidates(options: TransportOptions & {connectionIds:string[]}) {
  const read=createDirectoryTransport(options), seen=new Set<string>();
  const result:{id:string;connectionId:string;name:string;enabled:boolean;paused:boolean}[]=[];
  let total:number|undefined, offset=0;
  while(true){
    const page=z.object({data:z.array(z.object({id:identifier,enterprise_connection_id:identifier.nullable(),name:z.string().max(1000),enabled:z.boolean(),paused:z.boolean()})).max(100),total_count:z.number().int().min(0).max(1000)}).parse(await read(`/v1/directories?limit=100&offset=${offset}`));
    if(total!==undefined&&total!==page.total_count)throw new IdentityDirectoryReadUnavailable();total=page.total_count;
    for(const item of page.data){if(seen.has(item.id))throw new IdentityDirectoryReadUnavailable();seen.add(item.id);if(item.enterprise_connection_id&&options.connectionIds.includes(item.enterprise_connection_id))result.push({id:item.id,connectionId:item.enterprise_connection_id,name:item.name,enabled:item.enabled,paused:item.paused});}
    offset+=page.data.length;if(offset===total)break;if(offset>total||!page.data.length)throw new IdentityDirectoryReadUnavailable();
  }
  await options.assertCurrent();return result;
}
