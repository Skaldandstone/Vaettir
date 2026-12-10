"use client";
import { useState } from "react";
import { ActionButton } from "@/components/ui/ActionButton";
import { roleLabel } from "@/lib/membership";
import { trpcReact } from "@/lib/trpcReact";
const API_KEY_ROLES = ["VIEWER", "COMPLIANCE_AUDITOR", "EDITOR", "ADMIN"];
const cellStyle = {
  border: "1px solid var(--line)",
  padding: "6px 10px",
  textAlign: "left" as const,
};
export function ApiKeysSection({
  organizationId,
  projectId,
}: {
  organizationId: string;
  projectId?: string;
}) {
  const utils = trpcReact.useUtils();
  const keysQuery = trpcReact.apiKeys.list.useQuery({
    organizationId,
    projectId,
  });
  const keys = keysQuery.data ?? [];
  const loading = keysQuery.isPending;
  const loadError = keysQuery.error?.message ?? null;
  const createMutation = trpcReact.apiKeys.create.useMutation();
  const revokeMutation = trpcReact.apiKeys.revoke.useMutation();
  const [error, setError] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<string[]>([
    "READ_CASES",
    "READ_RUNS",
  ]);
  const [name, setName] = useState("");
  const [role, setRole] = useState("EDITOR");
  const [creating, setCreating] = useState(false);
  const [freshKey, setFreshKey] = useState<string | null>(null);

  function load() {
    void utils.apiKeys.list.invalidate({ organizationId, projectId });
  }

  async function create() {
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const res = await createMutation.mutateAsync({
        organizationId,
        projectId,
        permissions: projectId
          ? (permissions as (
              "READ_CASES" | "WRITE_CASES" | "READ_RUNS" | "SUBMIT_RESULTS"
            )[])
          : undefined,
        name: name.trim(),
        role: role as never,
      });
      setFreshKey(res.key);
      setName("");
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  }

  async function revoke(id: string) {
    if (
      !confirm(
        "Revoke this key? Anything using it will stop working immediately.",
      )
    )
      return;
    await revokeMutation.mutateAsync({ id });
    load();
  }

  return (
    <div style={{ marginTop: 32 }}>
      <h2>API keys</h2>
      <a href="/guide#permissions" className="btn-secondary">
        Help
      </a>

      {freshKey && (
        <div
          className="panel"
          style={{ borderColor: "var(--frost)", marginBottom: 12 }}
        >
          <p style={{ margin: 0 }}>
            <strong>Copy this now â€” it won&apos;t be shown again:</strong>
          </p>
          <code
            style={{ display: "block", marginTop: 6, wordBreak: "break-all" }}
          >
            {freshKey}
          </code>
          <button
            className="btn-secondary"
            style={{ marginTop: 8 }}
            onClick={() => setFreshKey(null)}
          >
            Done
          </button>
        </div>
      )}

      {(error ?? loadError) && (
        <p style={{ color: "var(--ember)" }}>{error ?? loadError}</p>
      )}
      {loading && <p>Loadingâ€¦</p>}

      {!loading && (
        <table
          style={{
            borderCollapse: "collapse",
            width: "100%",
            marginBottom: 16,
          }}
        >
          <thead>
            <tr>
              <th style={cellStyle}>Name</th>
              <th style={cellStyle}>Key</th>
              <th style={cellStyle}>Role</th>
              <th style={cellStyle}>Last used</th>
              <th style={cellStyle}></th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id} style={{ opacity: k.revokedAt ? 0.5 : 1 }}>
                <td style={cellStyle}>
                  {k.name}
                  {!projectId && k.projectId && (
                    <span title={`Project: ${k.projectId}`}>
                      {" "}
                      · Project key
                    </span>
                  )}
                </td>
                <td style={cellStyle}>
                  <code>{k.keyPrefix}â€¦</code>
                </td>
                <td style={cellStyle}>{roleLabel(k.role)}</td>
                <td style={cellStyle}>
                  {k.lastUsedAt
                    ? new Date(k.lastUsedAt).toLocaleString()
                    : "never"}
                </td>
                <td style={cellStyle}>
                  {k.revokedAt ? (
                    "revoked"
                  ) : (
                    <button
                      className="btn-secondary"
                      onClick={() => revoke(k.id)}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {keys.length === 0 && (
              <tr>
                <td colSpan={5} style={cellStyle} className="text-muted">
                  No API keys yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}

      {projectId && (
        <fieldset>
          <legend>Permissions</legend>
          {(
            [
              "READ_CASES",
              "WRITE_CASES",
              "READ_RUNS",
              "SUBMIT_RESULTS",
            ] as const
          ).map((permission) => (
            <label key={permission} style={{ marginRight: 12 }}>
              <input
                type="checkbox"
                checked={permissions.includes(permission)}
                onChange={(event) =>
                  setPermissions((current) =>
                    event.target.checked
                      ? [...current, permission]
                      : current.filter((p) => p !== permission),
                  )
                }
              />
              {permission.toLowerCase().replaceAll("_", " ")}
            </label>
          ))}
        </fieldset>
      )}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Key name, e.g. GitHub Actions"
          style={{ flex: 1 }}
        />
        <select
          value={role}
          onChange={(e) => {
            setRole(e.target.value);
            if (projectId && e.target.value === "VIEWER")
              setPermissions((current) =>
                current.filter((p) => p === "READ_CASES" || p === "READ_RUNS"),
              );
          }}
        >
          {(projectId ? ["VIEWER", "EDITOR"] : API_KEY_ROLES).map((r) => (
            <option key={r} value={r}>
              {roleLabel(r)}
            </option>
          ))}
        </select>
        <ActionButton
          className="btn-primary"
          onClick={create}
          disabled={
            creating || !name.trim() || (!!projectId && !permissions.length)
          }
          tooltip={<>{creating ? "Creatingâ€¦" : "+ New key"}</>}
        >
          {creating ? "Creatingâ€¦" : "New key"}
        </ActionButton>
      </div>
    </div>
  );
}
