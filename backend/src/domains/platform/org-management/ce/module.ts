import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  TOrganizationsService,
  TOrgPermissionService,
  TOrgUserMembershipService
} from "@app/domains/platform/organizations/ce/module";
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
  TOidcEmailPolicy,
  TOrgSsoMethods,
  TOrgSsoSettings
} from "./services/dependencies";
import { IncidentContactsService, TIncidentContactsService } from "./services/incident-contacts/service";
import { InvitationMailService } from "./services/invitation-mail/service";
import { InvitationReminderService, TInvitationReminderService } from "./services/invitation-reminders/service";
import { InvitationResendService, TInvitationResendService } from "./services/invitation-resends/service";
import {
  InvitationVerificationService,
  TInvitationVerificationService
} from "./services/invitation-verification/service";
import { InvitationService, TInvitationService } from "./services/invitations/service";
import { InviteQuotaService } from "./services/invite-quota/service";
import { OrgRoleService, TOrgRoleService } from "./services/org-roles/service";

export type { TEmailDomainOwnership, TOidcEmailPolicy, TOrgSsoMethods } from "./services/dependencies";
export type { TIncidentContactsService } from "./services/incident-contacts/service";
export type { TInvitationService, TInviteLink } from "./services/invitations/service";
export type { TInvitationReminderService } from "./services/invitation-reminders/service";
export type { TInvitationResendService, TResentMembership } from "./services/invitation-resends/service";
export type { TInvitationVerificationService } from "./services/invitation-verification/service";
export type { TOrgRoleService } from "./services/org-roles/service";
export { registerIncidentContactRouter } from "./router/incident-contact-router";
export {
  registerOrganizationRouter,
  registerOrganizationV2Router,
  registerUserOrganizationsRouter
} from "./router/organization-router";
export { registerOrgGroupMembershipRouter } from "./router/org-group-membership-router";

export type TInvitationConfig = {
  siteUrl?: string;
  isCloud: boolean;
  isSmtpConfigured: boolean;
  authSecret: string;
  signupTokenLifetime: string;
};

export type TOrgManagementDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  orgPermissionService: TOrgPermissionService;
  orgUserMembershipService: TOrgUserMembershipService;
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
  orgSsoSettings: TOrgSsoSettings;
  mailer: TDomainMailer;
  invitations: TInvitationConfig;
};

export class OrgManagementModule {
  readonly incidentContactsService: TIncidentContactsService;

  readonly orgRoleService: TOrgRoleService;

  readonly invitationService: TInvitationService;

  readonly invitationResendService: TInvitationResendService;

  readonly invitationVerificationService: TInvitationVerificationService;

  readonly invitationReminderService: TInvitationReminderService;

  constructor({
    db,
    keyStore,
    orgPermissionService,
    orgUserMembershipService,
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
    orgSsoSettings,
    mailer,
    invitations
  }: TOrgManagementDeps) {
    const connection = poolStoreConnection(db);
    this.incidentContactsService = new IncidentContactsService(
      orgPermissionService,
      new IncidentContactStore(connection),
      licenseService
    );
    this.orgRoleService = new OrgRoleService(
      orgPermissionService,
      licenseService,
      roleService,
      externalGroupRoleMappings
    );
    const invitationMailService = new InvitationMailService(mailer, orgSsoMethods, {
      siteUrl: invitations.siteUrl,
      isSmtpConfigured: invitations.isSmtpConfigured
    });
    const inviteQuotaService = new InviteQuotaService(licenseService, new InviteQuotaCache(keyStore), {
      isCloud: invitations.isCloud
    });
    this.invitationService = new InvitationService(
      userService,
      inviteeAccountService,
      federatedAccountService,
      oneTimeTokenService,
      orgUserMembershipService,
      membershipService,
      organizationsService,
      orgSsoSettings,
      instanceConfigService,
      emailDomainOwnership,
      oidcEmailPolicy,
      inviteQuotaService,
      invitationMailService
    );
    this.invitationResendService = new InvitationResendService(
      orgPermissionService,
      userService,
      membershipService,
      organizationsService,
      orgSsoSettings,
      instanceConfigService,
      oneTimeTokenService,
      inviteQuotaService,
      invitationMailService
    );
    this.invitationVerificationService = new InvitationVerificationService(
      userService,
      membershipService,
      oneTimeTokenService,
      organizationsService,
      orgSsoSettings,
      instanceConfigService,
      { authSecret: invitations.authSecret, signupTokenLifetime: invitations.signupTokenLifetime }
    );
    this.invitationReminderService = new InvitationReminderService(
      membershipService,
      organizationsService,
      orgSsoSettings,
      oneTimeTokenService,
      invitationMailService
    );
  }
}
