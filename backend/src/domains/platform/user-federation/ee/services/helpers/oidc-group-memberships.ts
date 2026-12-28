import { ExternalSystemError } from "@app/domains/lib/errors";

// The group names a token or userinfo response asserts under the config's groups claim: a single name or a list.
// Undefined when the claim isn't there, which is different from an empty list: the IdP said nothing, rather than that
// the user is in no group. Any other value is refused rather than partly read, because syncing part of a list would
// remove the user from groups the IdP still asserts.
export const readOidcGroupsClaim = (claims: Record<string, unknown>, claimName: string): string[] | undefined => {
  const value = claims[claimName];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((group): group is string => typeof group === "string")) return value;
  throw new ExternalSystemError({
    message: `Your identity provider sent the '${claimName}' claim in a format Infisical can't read: it must be a group name or a list of group names. Ask your organization admin to check how the identity provider sends that claim.`
  });
};

// The groups a sign-in syncs, undefined when it syncs none. Some identity providers release groups only from userinfo,
// so it is read when the ID token lacks the claim. A failed read stops the sign-in: syncing nothing would remove the user
// from every group.
export const resolveOidcSignInGroups = async ({
  idTokenClaims,
  claimName,
  syncsGroups,
  readUserinfo
}: {
  idTokenClaims: Record<string, unknown>;
  claimName: string;
  syncsGroups: boolean;
  // Absent when the issuer has no userinfo endpoint.
  readUserinfo?: () => Promise<Record<string, unknown>>;
}): Promise<string[] | undefined> => {
  if (!syncsGroups) return undefined;
  const idTokenGroups = readOidcGroupsClaim(idTokenClaims, claimName);
  if (idTokenGroups !== undefined || !readUserinfo) return idTokenGroups;
  let userinfo: Record<string, unknown>;
  try {
    userinfo = await readUserinfo();
  } catch (error) {
    throw new ExternalSystemError({
      message: `Failed to read the '${claimName}' claim from your identity provider's userinfo endpoint. Try again, or ask your organization admin to check the OIDC SSO configuration.`,
      cause: error
    });
  }
  return readOidcGroupsClaim(userinfo, claimName);
};

type TResolveOidcGroupMembershipChangesDTO<TGroup extends { id: string; name: string }> = {
  // The raw groups claim from the OIDC IdP (readOidcGroupsClaim). Casing is preserved by the caller (it is recorded in
  // audit logs); matching below is case-insensitive.
  idpGroups: string[];
  // The user's current org group memberships.
  userGroupMemberships: { groupId: string; groupName: string }[];
  // Every group that exists in the org.
  orgGroups: TGroup[];
};

/**
 * Decides which org groups a user should be added to / removed from when syncing OIDC group
 * memberships. Group names are matched against the IdP "groups" claim case-insensitively; the
 * email claim is already lowercased on ingest, so group names are treated the same way.
 *
 * Because the groups table's unique constraint on (orgId, name) is case-sensitive, an org can
 * legally hold case-variant groups (e.g. "Engineering" and "engineering"). In that case a single
 * IdP claim adds the user to every variant they are not already a member of, and removal is driven
 * by the user's actual memberships so a group the user never joined is never queued for removal.
 */
export const resolveOidcGroupMembershipChanges = <TGroup extends { id: string; name: string }>({
  idpGroups,
  userGroupMemberships,
  orgGroups
}: TResolveOidcGroupMembershipChangesDTO<TGroup>): {
  groupsToAddUserTo: TGroup[];
  groupsToRemoveUserFrom: TGroup[];
} => {
  const idpGroupNames = new Set(idpGroups.map((groupName) => groupName.toLowerCase()));
  // Track current memberships by group ID (not name): when an org holds case-variant groups, the
  // user must still be added to every matching variant they are not actually a member of. Keying on
  // ID also keeps this consistent with how the removal path below is constructed.
  const userGroupIds = new Set(userGroupMemberships.map((membership) => membership.groupId));

  const groupsToAddUserTo = orgGroups.filter(
    (group) => idpGroupNames.has(group.name.toLowerCase()) && !userGroupIds.has(group.id)
  );

  const groupIdsToRemoveUserFrom = new Set(
    userGroupMemberships
      .filter((membership) => !idpGroupNames.has(membership.groupName.toLowerCase()))
      .map((membership) => membership.groupId)
  );
  const groupsToRemoveUserFrom = orgGroups.filter((group) => groupIdsToRemoveUserFrom.has(group.id));

  return { groupsToAddUserTo, groupsToRemoveUserFrom };
};
