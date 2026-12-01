export type TOrgMembershipRow = { orgId: string; isActive: boolean; directActorId: string | null };

// An actor's effective active org memberships: a direct row decides on its own; without one, any active group row does.
export class ActiveOrgMemberships {
  private constructor(private readonly activeOrgIds: ReadonlySet<string>) {}

  static fromRows(rows: TOrgMembershipRow[], actorId: string): ActiveOrgMemberships {
    const direct = new Map<string, boolean>();
    const viaGroup = new Set<string>();
    rows.forEach((row) => {
      if (row.directActorId === actorId) direct.set(row.orgId, Boolean(row.isActive));
      else if (row.isActive) viaGroup.add(row.orgId);
    });
    const active = new Set([...direct].filter(([, isActive]) => isActive).map(([orgId]) => orgId));
    viaGroup.forEach((orgId) => {
      if (!direct.has(orgId)) active.add(orgId);
    });
    return new ActiveOrgMemberships(active);
  }

  has(orgId: string): boolean {
    return this.activeOrgIds.has(orgId);
  }

  toSet(): Set<string> {
    return new Set(this.activeOrgIds);
  }
}
