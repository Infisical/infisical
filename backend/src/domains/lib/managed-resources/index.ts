// Resources a project template manages are read-only from inside the project. Project templates live outside the
// domains, so the check is bound after the domains are built; until then (and in tests) nothing is refused.

export enum ManagedResourceType {
  Environment = "environment",
  Role = "role",
  Membership = "membership",
  Identity = "identity"
}

export type TManagedResourceCheck = { projectId: string; resourceType: ManagedResourceType; resourceIds: string[] };

export type TManagedResourceGuard = {
  // Refuses when any of the project's resources is managed by a project template, naming the template. Scoped to the
  // project, so an id from another project finds nothing and the caller's own not-found check answers.
  assertNotManaged(input: TManagedResourceCheck): Promise<void>;
};

export class ManagedResourceGuardPort implements TManagedResourceGuard {
  private guard: TManagedResourceGuard | null = null;

  bind(guard: TManagedResourceGuard): void {
    this.guard = guard;
  }

  async assertNotManaged(input: TManagedResourceCheck): Promise<void> {
    if (this.guard && input.resourceIds.length) await this.guard.assertNotManaged(input);
  }
}
