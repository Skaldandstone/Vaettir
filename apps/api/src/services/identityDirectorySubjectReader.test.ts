import { describe, expect, it, vi } from "vitest";
import { createIdentityDirectoryGroupReader } from "./identityDirectoryGroupReader.js";

const directory = { object: "directory", id: "dir_one", enterprise_connection_id: "ec_one", enabled: true, paused: false, updated_at: 1 };
const link = { id: "subject_one", directory_id: "dir_one", enterprise_connection_id: "ec_one", directory_enabled: true, groups: [{ id: "group_one" }] };
const user = { object: "user", id: "user_one", banned: false, locked: false, deprovisioned: false, directories: [link] };
function reader(value: unknown, after: unknown = directory) {
  const values = [directory, value, after];
  const request = vi.fn(async () => new Response(JSON.stringify(values.shift()), { status: 200 }));
  return { request, source: createIdentityDirectoryGroupReader({directoryId: "dir_one", enterpriseConnectionId: "ec_one", secretKey: "sk_test_SYNTHETIC", fetch: request as typeof fetch, assertCurrent: async () => {}}) };
}
describe("directory subject reconciliation source", () => {
  it("requests complete directory links and groups using the exact Clerk subject", async () => {
    const f = reader(user);
    expect(await f.source.readSubject("user_one", "subject_one")).toEqual({ complete: true, active: true, externalSubjectId: "subject_one", clerkSubject: "user_one", externalGroupIds: ["group_one"] });
    expect(f.request.mock.calls[1]?.[0]).toBe("https://api.clerk.com/v1/users/user_one?include_directory_data=true");
  });
  it.each([
    {...user, directories: []},
    {...user, directories: [{...link, groups: []}]},
    {...user, deprovisioned: true}, {...user, banned: true},
    {...user, directories: [{...link, directory_enabled: false}]},
  ])("withdraws only the observed source contribution", async value => {
    expect((await reader(value).source.readSubject("user_one", "subject_one"))?.externalGroupIds).toEqual([]);
  });
  it.each([
    {...user, id: "other_user"}, {...user, directories: undefined},
    {...user, directories: [{...link, groups: undefined}]},
    {...user, directories: [{...link, id: "rebound_subject"}]},
    {...user, directories: [{...link, enterprise_connection_id: "foreign_connection"}]},
    {...user, directories: [link, {...link, directory_id: "other_source"}]},
    {...user, directories: [link, link]},
  ])("refuses incomplete, rebound or ambiguous multi-source evidence", async value => {
    await expect(reader(value).source.readSubject("user_one", "subject_one")).rejects.toThrow("Directory group evidence is unavailable");
  });
  it("refuses a connection change across the provider read", async () => {
    await expect(reader(user, {...directory, updated_at: 2}).source.readSubject("user_one", "subject_one")).rejects.toThrow();
  });
  it("does not create a binding from a missing link", async () => {
    expect(await reader({...user,directories:[]}).source.readSubject("user_one")).toBeNull();
  });
});
