import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TAccessTokenService, TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  TOrganizationsService,
  TOrgMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";
import {
  TFederatedAccountService,
  TInviteeAccountService,
  TOneTimeTokenService,
  TUserService
} from "@app/domains/platform/user-accounts/ce/module";

import { IncidentContactStore } from "./data-access/incident-contact-store";
import { InviteQuotaCache } from "./data-access/invite-quota-cache";
import {
  TEmailDomainOwnership,
  TExternalGroupRoleMappings,
  TFolderGrantPermissions,
  TOidcEmailPolicy,
  TOrgManagementStores,
  TOrgSsoMethods
} from "./services/dependencies";
import { OrgIdentityListing } from "./services/identity-listings/listing";
import { IdentityListingService, TIdentityListingService } from "./services/identity-listings/service";
import {
  IdentityOrgMembershipService,
  TIdentityOrgMembershipService
} from "./services/identity-org-memberships/service";
import { IncidentContactsService, TIncidentContactsService } from "./services/incident-contacts/service";
import { InvitationService, TInvitationConfig, TInvitationService } from "./services/invitations/service";
import { OrgRoleService, TOrgRoleService } from "./services/org-roles/service";

export type {
  TEmailDomainOwnership,
  TFolderGrantPermissions,
  TOidcEmailPolicy,
  TOrgSsoMethods
} from "./services/dependencies";
export type { TIdentityListingService } from "./services/identity-listings/service";
export type { TIdentityOrgMembershipService } from "./services/identity-org-memberships/service";
export type { TIncidentContactsService } from "./services/incident-contacts/service";
export type { TInvitationService, TInviteLink, TResentMembership } from "./services/invitations/service";
export type { TOrgRoleService } from "./services/org-roles/service";
export {
  registerIdentityListingRouter,
  registerIdentityListingV2Router,
  registerOrgIdentityMembershipsRouter
} from "./router/identity-listing-router";
export { registerIdentityOrgMembershipRouter } from "./router/identity-org-membership-router";
export { registerIncidentContactRouter } from "./router/incident-contact-router";
export {
  registerOrganizationRouter,
  registerOrganizationV2Router,
  registerUserOrganizationsRouter
} from "./router/organization-router";
export { registerOrgGroupMembershipRouter } from "./router/org-group-membership-router";

export type TOrgManagementDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  orgPermissionService: TOrgPermissionService;
  orgMembershipService: TOrgMembershipService;
  organizationsService: TOrganizationsService;
  membershipService: TMembershipService;
  licenseService: TLicenseService;
  roleService: TRoleService;
  instanceConfigService: TInstanceConfigService;
  userService: TUserService;
  inviteeAccountService: TInviteeAccountService;
  federatedAccountService: TFederatedAccountService;
  oneTimeTokenService: TOneTimeTokenService;
  externalGroupRoleMappings: TExternalGroupRoleMappings;
  emailDomainOwnership: TEmailDomainOwnership;
  oidcEmailPolicy: TOidcEmailPolicy;
  orgSsoMethods: TOrgSsoMethods;
  mailer: TDomainMailer;
  invitations: TInvitationConfig;
  identityService: TIdentityService;
  accessTokenService: TAccessTokenService;
  projectsService: TProjectsService;
  folderGrantPermissions: TFolderGrantPermissions;
};

export class OrgManagementModule {
  readonly incidentContactsService: TIncidentContactsService;

  readonly orgRoleService: TOrgRoleService;

  readonly invitationService: TInvitationService;

  readonly identityOrgMembershipService: TIdentityOrgMembershipService;

  readonly identityListingService: TIdentityListingService;

  constructor({
    db,
    keyStore,
    orgPermissionService,
    orgMembershipService,
    organizationsService,
    membershipService,
    licenseService,
    roleService,
    instanceConfigService,
    userService,
    inviteeAccountService,
    federatedAccountService,
    oneTimeTokenService,
    externalGroupRoleMappings,
    emailDomainOwnership,
    oidcEmailPolicy,
    orgSsoMethods,
    mailer,
    invitations,
    identityService,
    accessTokenService,
    projectsService,
    folderGrantPermissions
  }: TOrgManagementDeps) {
    const connection = poolStoreConnection(db);
    this.incidentContactsService = new IncidentContactsService(
      orgPermissionService,
      new IncidentContactStore(connection)
    );
    this.orgRoleService = new OrgRoleService(
      orgPermissionService,
      licenseService,
      roleService,
      externalGroupRoleMappings
    );
    this.invitationService = new InvitationService(
      userService,
      inviteeAccountService,
      new InviteQuotaCache(keyStore),
      orgPermissionService,
      orgMembershipService,
      membershipService,
      organizationsService,
      orgSsoMethods,
      licenseService,
      instanceConfigService,
      emailDomainOwnership,
      oidcEmailPolicy,
      federatedAccountService,
      oneTimeTokenService,
      mailer,
      invitations
    );
    const identityListing = new OrgIdentityListing({ identityService, membershipService, projectsService });
    this.identityOrgMembershipService = new IdentityOrgMembershipService(
      orgPermissionService,
      orgMembershipService,
      identityService,
      accessTokenService,
      new TransactionRunner<TOrgManagementStores>(db, (_trx, locks) => ({ locks })),
      identityListing
    );
    this.identityListingService = new IdentityListingService({
      listing: identityListing,
      identityService,
      membershipService,
      orgPermissionService,
      folderGrantPermissions,
      projectsService
    });
  }
}
