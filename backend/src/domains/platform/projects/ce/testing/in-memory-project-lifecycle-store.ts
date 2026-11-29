import { ProjectsSchema, TProjects } from "@app/db/schemas";

import { TSoftDeleteChanges } from "../models/project-deletion";
import { TDeletedProjectView, TProjectLifecycleStore } from "../services/dependencies";

// Projects' deletion state in memory. Who deleted a project is kept as the actor only: names and emails come from
// tables this store doesn't model, so they read null here and are tested on Postgres.
export class InMemoryProjectLifecycleStore implements TProjectLifecycleStore {
  readonly rows = new Map<string, TProjects>();

  add(row: Partial<TProjects> & Pick<TProjects, "id" | "orgId" | "name" | "slug" | "type">): TProjects {
    const now = new Date();
    const parsed = ProjectsSchema.parse({ createdAt: now, updatedAt: now, ...row });
    this.rows.set(parsed.id, parsed);
    return { ...parsed };
  }

  snapshot() {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restoreSnapshot(snapshot: unknown) {
    this.rows.clear();
    (snapshot as Map<string, TProjects>).forEach((row, id) => this.rows.set(id, row));
  }

  async findIncludingDeleted(projectId: string) {
    const row = this.rows.get(projectId);
    return row ? { ...row } : null;
  }

  async listDeleted(orgId: string, type?: string): Promise<TDeletedProjectView[]> {
    const now = Date.now();
    return [...this.rows.values()]
      .filter((row) => row.orgId === orgId && row.softDeletedAt && row.deleteAfter && row.deleteAfter.getTime() > now)
      .filter((row) => !type || row.type === type)
      .sort((a, b) => (a.deleteAfter as Date).getTime() - (b.deleteAfter as Date).getTime())
      .map((row) => {
        let deletedBy: TDeletedProjectView["deletedBy"] = null;
        if (row.deletedByActorId && row.deletedByActorType === "user") {
          deletedBy = {
            type: "user",
            id: row.deletedByActorId,
            email: null,
            username: null,
            firstName: null,
            lastName: null
          };
        } else if (row.deletedByActorId && row.deletedByActorType === "identity") {
          deletedBy = { type: "identity", id: row.deletedByActorId, name: "" };
        }
        return {
          id: row.id,
          name: row.name,
          type: row.type,
          deleteAfter: row.deleteAfter as Date,
          softDeletedAt: row.softDeletedAt as Date,
          deletedBy
        };
      });
  }

  private write(projectId: string, when: (row: TProjects) => boolean, changes: Partial<TProjects>) {
    const row = this.rows.get(projectId);
    if (!row || !when(row)) return null;
    const updated = { ...row, ...changes, updatedAt: new Date() };
    this.rows.set(projectId, updated);
    return { ...updated };
  }

  async softDelete(projectId: string, changes: TSoftDeleteChanges) {
    return this.write(projectId, (row) => !row.deleteAfter, changes);
  }

  async expire(projectId: string, { slug, now }: { slug: string; now: Date }) {
    return this.write(projectId, (row) => Boolean(row.deleteAfter), { deleteAfter: now, slug });
  }

  async restore(projectId: string, now: Date) {
    return this.write(projectId, (row) => Boolean(row.deleteAfter && row.deleteAfter.getTime() > now.getTime()), {
      deleteAfter: null,
      softDeletedAt: null,
      deletedByActorType: null,
      deletedByActorId: null
    });
  }

  async deleteById(projectId: string) {
    const row = this.rows.get(projectId);
    if (!row) return null;
    this.rows.delete(projectId);
    return { ...row };
  }
}
