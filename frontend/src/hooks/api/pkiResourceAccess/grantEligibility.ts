import { type PickerListSource, type PickerListState, resolvePickerList } from "./pickerList";

export type PkiProductRole = {
  role: string;
  isTemporary: boolean;
  temporaryAccessEndTime?: string | null;
};

const holdsLiveProductRole = (roles: readonly PkiProductRole[], now: Date) =>
  roles.some(
    (role) =>
      role.role !== "no-access" &&
      (!role.isTemporary ||
        (role.temporaryAccessEndTime != null && now < new Date(role.temporaryAccessEndTime)))
  );

// The API refuses a grant when the member's own org membership is deactivated or no Certificate Manager membership,
// direct or through a group, holds a live role ($productAccess in pki-resource-access-service.ts). Roles the picker
// hasn't loaded count as absent, so it never offers a member the API might refuse.
export const isPkiGrantRefused = (
  {
    isOrgMembershipActive,
    productRoles
  }: { isOrgMembershipActive?: boolean; productRoles: readonly PkiProductRole[] },
  now: Date
) => isOrgMembershipActive === false || !holdsLiveProductRole(productRoles, now);

export type PkiProjectGroup = {
  roles: readonly PkiProductRole[];
  // Undefined while the group's members are loading or failed to load.
  memberIds?: ReadonlySet<string>;
};

// For a user or machine identity: their own roles plus those of every loaded project group that lists them.
export const isPrincipalGrantRefused = (
  principalId: string,
  {
    isOrgMembershipActive,
    ownRoles,
    groups
  }: {
    isOrgMembershipActive?: boolean;
    ownRoles: readonly PkiProductRole[];
    groups: readonly PkiProjectGroup[] | undefined;
  },
  now: Date
) =>
  isPkiGrantRefused(
    {
      isOrgMembershipActive,
      productRoles: [
        ...ownRoles,
        ...(groups ?? []).filter((g) => g.memberIds?.has(principalId)).flatMap((g) => g.roles)
      ]
    },
    now
  );

export const isGroupGrantRefused = (group: { roles: readonly PkiProductRole[] }, now: Date) =>
  isPkiGrantRefused({ productRoles: group.roles }, now);

export type PkiCandidateOption = { value: string; label: string; description: string };

type ProjectUserRow = {
  user: {
    id: string;
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
    username: string;
    isOrgMembershipActive: boolean;
  };
  roles: readonly PkiProductRole[];
};

type GroupRow = { group: { id: string }; roles: readonly PkiProductRole[] };

export const resolveUserCandidates = ({
  users,
  groups,
  groupUserIds,
  existingIds,
  warning,
  now
}: {
  users: { data?: readonly ProjectUserRow[]; error?: unknown };
  groups: { data?: readonly GroupRow[]; error?: unknown };
  groupUserIds: readonly { groupId: string; data?: readonly string[]; error?: unknown }[];
  existingIds: ReadonlySet<string>;
  warning: string;
  now: Date;
}): PickerListState<PkiCandidateOption> => {
  const membersByGroup = new Map(groupUserIds.map((g) => [g.groupId, g.data]));
  const loadedGroups = groups.data?.map((g) => {
    const members = membersByGroup.get(g.group.id);
    return { roles: g.roles, memberIds: members ? new Set(members) : undefined };
  });
  // A group lookup still loading counts as loaded and empty, so members with a live role of their own show at once;
  // a failed one leaves the others usable and shows the warning.
  const groupLookups: PickerListSource[] = [groups, ...groupUserIds].map((source) => ({
    data: source.error ? undefined : (source.data ?? []),
    error: source.error
  }));
  return resolvePickerList(
    [users],
    () => {
      const all = (users.data ?? []).filter((u) => u.user?.id);
      return {
        all,
        usable: all
          .filter(
            (u) =>
              !existingIds.has(u.user.id) &&
              !isPrincipalGrantRefused(
                u.user.id,
                {
                  isOrgMembershipActive: u.user.isOrgMembershipActive,
                  ownRoles: u.roles,
                  groups: loadedGroups
                },
                now
              )
          )
          .map(({ user }) => ({
            value: user.id,
            label:
              [user.firstName, user.lastName].filter(Boolean).join(" ") ||
              user.email ||
              user.username,
            description: user.email || user.username
          }))
      };
    },
    { partial: { sources: groupLookups, warning } }
  );
};
