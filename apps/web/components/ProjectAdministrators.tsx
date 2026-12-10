"use client";
import { useState } from "react";
import { trpcReact } from "@/lib/trpcReact";
import { roleLabel } from "@/lib/membership";

export function ProjectAdministrators({ projectId }: { projectId: string }) {
  const query = trpcReact.project.administrators.useQuery({ projectId });
  const save = trpcReact.project.setAdministrator.useMutation();
  const utils = trpcReact.useUtils();
  const [error, setError] = useState("");
  async function change(membershipId: string, enabled: boolean) {
    if (
      !window.confirm(
        enabled
          ? "Give this member project admin access?"
          : "Remove this member’s project admin access?",
      )
    )
      return;
    setError("");
    try {
      await save.mutateAsync({ projectId, membershipId, enabled });
      await Promise.all([
        query.refetch(),
        utils.project.byId.invalidate({ id: projectId }),
      ]);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Access could not be saved.",
      );
    }
  }
  return (
    <section className="panel">
      <h2>
        Project admins{" "}
        <a className="btn-secondary" href="/guide#permissions">
          Help
        </a>
      </h2>
      {(error || query.error) && (
        <p role="alert">{error || query.error?.message}</p>
      )}
      {query.isPending && <p role="status">Loading…</p>}
      <table style={{ width: "100%" }}>
        <thead>
          <tr>
            <th>Member</th>
            <th>Access</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {query.data?.map((member) => (
            <tr key={member.id}>
              <td>{member.name}</td>
              <td>
                {member.projectAdmin ? "Project admin" : roleLabel(member.role)}
              </td>
              <td>
                {member.role === "EDITOR" && member.seatType === "FULL" && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={save.isPending}
                    onClick={() => void change(member.id, !member.projectAdmin)}
                  >
                    {member.projectAdmin ? "Remove" : "Make admin"}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
