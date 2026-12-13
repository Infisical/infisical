import { TListMySessionsDTO } from "./types";

export const userKeys = {
  getUser: ["user"] as const,
  getMyDuplicateAccount: ["user-duplicate-account"] as const,
  myDeletionEligibility: ["user-deletion-eligibility"] as const,
  getPrivateKey: ["user"] as const,
  userAction: ["user-action"] as const,
  userProjectFavorites: (orgId: string) => [{ orgId }, "user-project-favorites"] as const,
  getOrgMembership: (orgId: string, orgMembershipId: string) =>
    [{ orgId, orgMembershipId }, "org-membership"] as const,
  allOrgMembershipProjectMemberships: (orgId: string) => [orgId, "all-user-memberships"] as const,
  forOrgMembershipProjectMemberships: (
    orgId: string,
    orgMembershipId: string,
    params: object = {}
  ) =>
    [...userKeys.allOrgMembershipProjectMemberships(orgId), { orgMembershipId }, params] as const,
  getOrgMembershipProjectMemberships: (orgId: string, username: string) =>
    [{ orgId, username }, "org-membership-project-memberships"] as const,
  getOrgUsers: (orgId: string) => [{ orgId }, "user"],
  getOrgUserAccess: (orgId: string) => [{ orgId }, "user", "access"] as const,
  allOrgUserAccess: [{}, "user", "access"] as const,
  myIp: ["ip"] as const,
  myAPIKeys: ["api-keys"] as const,
  myAPIKeysV2: ["api-keys-v2"] as const,
  mySessions: ["sessions"] as const,
  mySessionsList: (params: TListMySessionsDTO) => [...userKeys.mySessions, params] as const,
  listUsers: ["user-list"] as const,
  totpRegistration: ["totp-registration"],
  totpConfiguration: ["totp-configuration"],
  mfaRecoveryCodes: ["mfa-recovery-codes"],
  listUserGroupMemberships: (username: string) => [{ username }, "user-group-memberships"] as const,
  myOrganizationProjects: (orgId: string) => [{ orgId }, "organization-projects"] as const
};
