import { OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TGroupManagementService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TFederatedAccountService,
  TProviderSession,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { TOrgSsoSettingsStore } from "../../../ce/services/dependencies";
import { resolveAndAdmitExternalAccount } from "../../../ce/services/helpers/account-admission";
import { LdapGroupMap } from "../../models/ldap-group-map";
import {
  TLdapClient,
  TLdapConfigStore,
  TLdapGroup,
  TLdapGroupMapStore,
  TLdapTlsOptions,
  TUserGroupMembershipChange,
  TUserGroupMemberships,
  TVerifiedEmailDomains
} from "../dependencies";
import { decryptLdapServer } from "../helpers/ldap-server";
import { assertAccountDomainOwned, beginSsoSignIn } from "../helpers/sso-sign-in";
import { toUserGroupRef } from "../helpers/user-group-ref";

// The org's active LDAP config with its credentials decrypted, as the login strategy reads it.
export type TLdapLoginConfig = {
  id: string;
  organization: string;
  isActive: boolean;
  url: string;
  bindDN: string;
  bindPass: string;
  uniqueUserAttribute: string;
  searchBase: string;
  searchFilter: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  caCert: string;
  clientCertificate: string;
  clientKeyCertificate: string;
};

// The passport-ldapauth options for a login: the server to bind to, at an address that was checked.
export type TLdapLoginOptions = {
  server: {
    url: string;
    bindDN: string;
    bindCredentials: string;
    uniqueUserAttribute: string;
    searchBase: string;
    searchFilter: string;
    tlsOptions?: TLdapTlsOptions;
  };
  passReqToCallback: true;
};

export type TLdapSignInInput = {
  ldapConfigId: string;
  externalId: string;
  firstName: string;
  lastName: string;
  email: string;
  orgId: string;
  ip: string;
  userAgent: string;
  groups?: TLdapGroup[];
  callbackPort?: number;
};

export type TLdapSignIn = TProviderSession & {
  // Set when this sign-in created the account, for the caller's sign-up telemetry.
  newUser: { username: string; email: string } | null;
};

export type TLdapSignInService = {
  // The active config of the org with this slug, and the options to bind to its server with.
  bootLogin(organizationSlug: string): Promise<{ opts: TLdapLoginOptions; ldapConfig: TLdapLoginConfig }>;
  // The groups the directory lists the user in, searched under the config's group search base.
  findUserGroups(ldapConfig: TLdapLoginConfig, user: { uid: string; dn: string }): Promise<TLdapGroup[]>;
  signIn(input: TLdapSignInInput): Promise<TLdapSignIn>;
};

export class LdapSignInService implements TLdapSignInService {
  constructor(
    private readonly ldapConfigStore: TLdapConfigStore,
    private readonly ldapGroupMapStore: TLdapGroupMapStore,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly orgMembershipService: TOrgMembershipService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettingsStore: Pick<TOrgSsoSettingsStore, "findByOrgId">,
    private readonly verifiedEmailDomains: TVerifiedEmailDomains,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly groupManagementService: TGroupManagementService,
    private readonly groupService: TGroupService,
    private readonly userGroupMemberships: TUserGroupMemberships,
    private readonly ldapClient: Pick<TLdapClient, "pinTarget" | "buildTlsOptions" | "searchGroups" | "isValidFilter">
  ) {}

  async bootLogin(organizationSlug: string): Promise<{ opts: TLdapLoginOptions; ldapConfig: TLdapLoginConfig }> {
    const organization = await this.organizationsService.findOrganizationBySlug(organizationSlug);
    if (!organization) {
      throw new EntityNotFoundError({ message: `Organization with slug '${organizationSlug}' not found` });
    }

    const ldapConfig = await this.findActiveConfig(organization.id);

    const { url, tlsOptions } = await this.ldapClient.pinTarget(
      ldapConfig.url,
      this.ldapClient.buildTlsOptions(ldapConfig)
    );
    const opts: TLdapLoginOptions = {
      server: {
        url,
        bindDN: ldapConfig.bindDN,
        bindCredentials: ldapConfig.bindPass,
        uniqueUserAttribute: ldapConfig.uniqueUserAttribute,
        searchBase: ldapConfig.searchBase,
        searchFilter: ldapConfig.searchFilter || "(uid={{username}})",
        ...(tlsOptions ? { tlsOptions } : {})
      },
      passReqToCallback: true
    };

    return { opts, ldapConfig };
  }

  async findUserGroups(ldapConfig: TLdapLoginConfig, user: { uid: string; dn: string }): Promise<TLdapGroup[]> {
    const groupFilter = "(|(memberUid={{.Username}})(member={{.UserDN}})(uniqueMember={{.UserDN}}))";
    const groupSearchFilter = (ldapConfig.groupSearchFilter || groupFilter)
      .replaceAll("{{.Username}}", user.uid)
      .replaceAll("{{.UserDN}}", user.dn);

    if (!this.ldapClient.isValidFilter(groupSearchFilter)) {
      throw new RuleViolationError({
        message:
          "The group search filter in this organization's LDAP configuration is invalid. Ask an organization admin to fix it under SSO & Provisioning > SSO."
      });
    }

    return this.ldapClient.searchGroups(ldapConfig, {
      filter: groupSearchFilter,
      base: ldapConfig.groupSearchBase
    });
  }

  async signIn({
    ldapConfigId,
    externalId,
    firstName,
    lastName,
    email,
    groups,
    orgId,
    ip,
    userAgent,
    callbackPort
  }: TLdapSignInInput): Promise<TLdapSignIn> {
    const { loginPolicy, ref, sanitizedEmail, account, organization, isIdpAuthoritative } = await beginSsoSignIn(
      {
        instanceConfigService: this.instanceConfigService,
        verifiedEmailDomains: this.verifiedEmailDomains,
        federatedAccountService: this.federatedAccountService,
        organizationsService: this.organizationsService,
        orgSsoSettingsStore: this.orgSsoSettingsStore
      },
      {
        loginMethod: LoginMethod.LDAP,
        disabledMessage: "Login with LDAP is disabled by administrator.",
        aliasType: UserAliasType.LDAP,
        externalId,
        email,
        orgId
      }
    );

    // The instance-level trustLdapEmails flag is a server admin's own decision to skip verification and is kept apart
    // from the IdP's authority.
    const skipEmailVerification = isIdpAuthoritative || loginPolicy.trustsLdapEmails();

    await assertAccountDomainOwned(this.verifiedEmailDomains, account, orgId);

    // A stale, still-unverified alias may point at another user's account, so the port writes nothing to it and the
    // group sync below skips it until the IdP proves control of it (the email-verification fallback issues no session).
    const resolution = await resolveAndAdmitExternalAccount(
      { federatedAccountService: this.federatedAccountService, orgMembershipService: this.orgMembershipService },
      {
        ref,
        expectedAliasId: account.alias?.id ?? null,
        email: sanitizedEmail,
        firstName,
        lastName,
        mailboxTrust: skipEmailVerification,
        newUser: { authMethods: [] },
        newAlias: { orgId, username: sanitizedEmail },
        fillMissingName: true,
        skipWritesWhenStale: true
      },
      {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: UserAliasType.LDAP,
        inviteEmail: account.alias ? undefined : sanitizedEmail
      }
    );

    try {
      await this.usageMeteringService.syncSeats(organization.id);

      const config = await this.ldapConfigStore.findInOrg({ id: ldapConfigId, orgId }, { readFrom: ReadFrom.Primary });
      if (config) {
        config.recordUse();
        await this.ldapConfigStore.saveLastUsed(config);
      }

      if (groups && !resolution.isStale) {
        await this.syncUserGroups({ ldapConfigId, userId: resolution.user.id, orgId, groups });
      }

      // When SSO is enforced or the instance trusts LDAP emails, the account is verified before a session is issued.
      const {
        user: _user,
        alias: _alias,
        ...session
      } = await this.federatedAccountService.signInWithExternalAccount({
        account: resolution,
        email: sanitizedEmail,
        authMethod: AuthMethod.LDAP,
        organizationId: organization.id,
        markVerified: skipEmailVerification,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true,
        ip,
        userAgent,
        callbackPort
      });

      return {
        ...session,
        audits: [...resolution.audits, ...session.audits],
        newUser: resolution.isNewUser ? { username: sanitizedEmail, email: sanitizedEmail } : null
      };
    } catch (error) {
      throw withSignInAudits(error, resolution.audits);
    }
  }

  private async findActiveConfig(orgId: string): Promise<TLdapLoginConfig> {
    const config = await this.ldapConfigStore.findActiveByOrgId(orgId);
    if (!config) {
      throw new EntityNotFoundError({
        message: `Failed to find organization LDAP data in organization with ID '${orgId}'`
      });
    }

    const server = await decryptLdapServer(this.kmsDataKeyService, config);
    const record = config.toJSON();

    return {
      id: record.id,
      organization: record.orgId,
      isActive: record.isActive,
      url: record.url,
      bindDN: server.bindDN,
      bindPass: server.bindPass,
      uniqueUserAttribute: record.uniqueUserAttribute,
      searchBase: record.searchBase,
      searchFilter: record.searchFilter,
      groupSearchBase: record.groupSearchBase,
      groupSearchFilter: record.groupSearchFilter,
      caCert: server.caCert,
      clientCertificate: server.clientCertificate,
      clientKeyCertificate: server.clientKeyCertificate
    };
  }

  // Makes the user's memberships in the groups the config maps match the directory's groups: a mapped group whose CN
  // the user is listed under is joined, any other mapped group is left. Groups the config does not map are untouched.
  private async syncUserGroups({
    ldapConfigId,
    userId,
    orgId,
    groups
  }: {
    ldapConfigId: string;
    userId: string;
    orgId: string;
    groups: TLdapGroup[];
  }) {
    const rootOrgId = await this.userGroupMemberships.resolveRootOrgId(orgId);
    const groupMaps = await this.ldapGroupMapStore.listByConfigId(ldapConfigId, { readFrom: ReadFrom.Primary });
    const mappedGroupIds = new Set(groupMaps.map((groupMap) => groupMap.groupId));

    const groupIdsToBePartOf = new Set(
      LdapGroupMap.groupIdsFor(
        groupMaps,
        groups.map((group) => group.cn)
      )
    );

    const orgGroupsById = new Map<string, { id: string; orgId: string; slug: string }>(
      (await this.groupManagementService.listOrgGroups(orgId, { readFrom: ReadFrom.Primary }))
        .filter(({ group }) => group.isOwnedBy(orgId))
        .map(({ group }) => [group.id, group])
    );
    const groupsToBePartOf = [...groupIdsToBePartOf].flatMap((groupId) => orgGroupsById.get(groupId) ?? []);
    const groupsCurrentlyPartOf = (
      await this.groupService.findUserGroupsInOrg({ orgId, userId }, { readFrom: ReadFrom.Primary })
    ).filter((group) => group.isOwnedBy(orgId) && mappedGroupIds.has(group.id));
    const currentGroupIds = new Set(groupsCurrentlyPartOf.map((group) => group.id));

    const changeFor = (
      action: TUserGroupMembershipChange["action"],
      group: { id: string; orgId: string; slug: string }
    ): TUserGroupMembershipChange => ({
      action,
      group: toUserGroupRef(group, rootOrgId),
      userIds: [userId],
      strict: true
    });
    await this.userGroupMemberships.applyUserGroupChanges([
      ...groupsToBePartOf.filter((group) => !currentGroupIds.has(group.id)).map((group) => changeFor("add", group)),
      ...groupsCurrentlyPartOf
        .filter((group) => !groupIdsToBePartOf.has(group.id))
        .map((group) => changeFor("remove", group))
    ]);
  }
}
