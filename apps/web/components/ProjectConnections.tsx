"use client";
import { useState } from "react";
import { trpcReact } from "@/lib/trpcReact";

export function ProjectConnections({ projectId }: { projectId: string }) {
  const query = trpcReact.projectConnections.list.useQuery({ projectId });
  const disconnect = trpcReact.projectConnections.disconnect.useMutation();
  const [error, setError] = useState("");
  async function remove(row: NonNullable<typeof query.data>[number]) {
    if (
      !window.confirm(
        "Disconnect this project’s access? Other projects will remain connected.",
      )
    )
      return;
    setError("");
    try {
      await disconnect.mutateAsync({
        projectId,
        kind: row.kind,
        id: row.id,
        confirmed: true,
      });
      await query.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Disconnect failed.");
    }
  }
  return (
    <section className="panel">
      <h2>
        Project connections{" "}
        <a className="btn-secondary" href="/guide#permissions">
          Help
        </a>
      </h2>
      {(error || query.error) && (
        <p role="alert">{error || query.error?.message}</p>
      )}
      {query.isPending && <p role="status">Loading…</p>}
      {!query.isPending && !query.data?.length && <p>No connections</p>}
      <table style={{ width: "100%" }}>
        <tbody>
          {query.data?.map((row) => (
            <tr key={`${row.kind}:${row.id}`}>
              <td title={row.id}>
                {row.provider} · {row.id.slice(-6)}
              </td>
              <td>{row.status.toLowerCase().replaceAll("_", " ")}</td>
              <td>
                <button
                  className="btn-secondary"
                  type="button"
                  disabled={
                    disconnect.isPending ||
                    ![
                      "VERIFIED",
                      "EXPIRED",
                      "FAILED",
                      "DENIED",
                      "REJECTED",
                    ].includes(row.status)
                  }
                  onClick={() => void remove(row)}
                >
                  Disconnect
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
