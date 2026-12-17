// Resources a project template manages are read-only from inside the project. Project templates live outside the
// domains, so the check is bound after the domains are built; until then (and in tests) nothing is refused.

export enum ManagedResourceType {
  Environment = "environment",
  Role = "role",
  Membership = "membership",
  Identity = "identity"
}

export type TManagedResourceGuard = {
  // Refuses when any of the resources is managed by a project template, naming the template.
  assertNotManaged(input: { resourceType: ManagedResourceType; resourceIds: string[] }): Promise<void>;
};

export class ManagedResourceGuardPort implements TManagedResourceGuard {
  private guard: TManagedResourceGuard | null = null;

  bind(guard: TManagedResourceGuard): void {
    this.guard = guard;
  }

  async assertNotManaged(input: { resourceType: ManagedResourceType; resourceIds: string[] }): Promise<void> {
    if (this.guard && input.resourceIds.length) await this.guard.assertNotManaged(input);
  }
}
