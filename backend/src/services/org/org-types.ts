import type { TActorContext } from "@app/domains/lib/actor-context";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { TActorInput } from "@app/lib/types";

import { SsoMfaTrust } from "../auth/auth-type";
import { TListActorProjectMembershipsFilter } from "../project-membership/project-membership-types";

export type TUpdateOrgMembershipDTO = {
  membershipId: string;
  role?: string;
  isActive?: boolean;
  metadata?: { key: string; value: string }[];
  orgId: string;
} & TActorInput;

export type TGetOrgMembershipDTO = {
  membershipId: string;
  orgId: string;
} & TActorInput;

export type TDeleteOrgMembershipDTO = {
  membershipId: string;
  orgId: string;
} & TActorInput;

export type TDeleteOrgMembershipsDTO = {
  membershipIds: string[];
  orgId: string;
} & TActorInput;

export type TInviteUserToOrgDTO = {
  inviteeEmails: string[];
  organizationRoleSlug: string;
  projects?: {
    id: string;
    projectRoleSlug?: string[];
  }[];
  orgId: string;
} & TActorInput;

export type TResendOrgMemberInvitationDTO = {
  membershipId: string;
  orgId: string;
} & TActorInput;

export type TVerifyUserToOrgDTO = {
  email: string;
  orgId: string;
  code: string;
};

export type TFindAllWorkspacesDTO = {
  orgId: string;
} & TActorInput;

export type TSecretShareBrandConfig = {
  primaryColor?: string;
  secondaryColor?: string;
} | null;

export type TUpdateOrgDTO = {
  data: Partial<{
    name: string;
    slug: string;
    scimEnabled: boolean;
    defaultMembershipRoleSlug: string;
    enforceMfa: boolean;
    allowedMfaMethods: MfaMethod[];
    allowSecretSharingOutsideOrganization: boolean;
    userTokenExpiration: string;
    secretsProductEnabled: boolean;
    pkiProductEnabled: boolean;
    kmsProductEnabled: boolean;
    scannerProductEnabled: boolean;
    shareSecretsProductEnabled: boolean;
    maxSharedSecretLifetime: number;
    maxSharedSecretViewLimit: number | null;
    blockDuplicateSecretSyncDestinations: boolean;
    allowCrossProjectSecretSharing: boolean;
    requireGatewayPools: boolean;
    gatewayAutoUpdateEnabled: boolean;
    mcpEnabled: boolean;
    secretShareBrandConfig: TSecretShareBrandConfig;
  }>;
  orgId: string;
} & TActorInput;

export type TOrgSsoSettings = {
  orgId: string;
  authEnforced: boolean;
  googleSsoAuthEnforced: boolean;
  bypassOrgAuthEnabled: boolean;
  ssoMfaTrust: SsoMfaTrust;
};

export type TUpdateOrgSsoSettingsDTO = {
  actor: TActorContext;
  data: Partial<Omit<TOrgSsoSettings, "orgId">>;
};

export type TGetOrgGroupsDTO = { orgId: string } & TActorInput;

export type TFindAllOrgMembersDTO = { orgId: string } & TActorInput;

export type TListProjectMembershipsByOrgMembershipIdDTO = {
  orgMembershipId: string;
  orgId: string;
} & TListActorProjectMembershipsFilter &
  TActorInput;

export enum OrgAuthMethod {
  OIDC = "oidc",
  SAML = "saml",
  LDAP = "ldap"
}

export const isScimCapableOrgAuthMethod = (orgAuthMethod?: string | null) =>
  orgAuthMethod === OrgAuthMethod.SAML || orgAuthMethod === OrgAuthMethod.OIDC;
