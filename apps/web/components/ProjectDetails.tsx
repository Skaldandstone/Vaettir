"use client";
import { trpcReact } from "@/lib/trpcReact";

export function ProjectDetails({ projectId }: { projectId: string }) {
  const query = trpcReact.project.byId.useQuery({ id: projectId });
  const save = trpcReact.project.update.useMutation();
  const utils = trpcReact.useUtils();
  if (!query.data) return null;
  return (
    <section className="panel">
      <h2>Project</h2>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          try {
            await save.mutateAsync({
              id: projectId,
              name: String(data.get("name")),
              defaultBranch: String(data.get("branch")),
            });
            await Promise.all([
              utils.project.byId.invalidate({ id: projectId }),
              utils.project.list.invalidate(),
            ]);
          } catch {
            /* The mutation error is shown below; the form remains intact. */
          }
        }}
      >
        <label>
          Project name
          <input name="name" defaultValue={query.data.name} required />
        </label>
        <label>
          Default branch
          <input
            name="branch"
            defaultValue={query.data.defaultBranch}
            required
          />
        </label>
        <button className="btn-primary" type="submit" disabled={save.isPending}>
          Save
        </button>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.isSuccess && <span role="status">Saved</span>}
      </form>
    </section>
  );
}
