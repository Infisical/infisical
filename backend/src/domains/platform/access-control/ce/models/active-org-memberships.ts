export type TOrgMembershipRow = { orgId: string; isActive: boolean; directActorId: string | null };

// An actor's effective org membership: its direct row decides on its own; without one, any active group row does.
export const activeOrgsOf = (rows: TOrgMembershipRow[], actorId: string): Set<string> => {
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
  return active;
};
