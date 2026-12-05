import { OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TFederatedAccountService,
  TProviderSession,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { sanitizeEmail, validateEmail } from "@app/lib/validator/validate-email";

import { resolveAndAdmitExternalAccount } from "../../../ce/services/helpers/account-admission";
import {
  TLdapClient,
  TLdapConfigStore,
  TLdapGroup,
  TLdapGroupMapStore,
  TLdapTlsOptions,
  TUserFederationEeStores,
  TUserGroupMemberships,
  TVerifiedEmailDomains
} from "../dependencies";
import { assertEmailDomainOwned, isIdpAuthoritativeForDomain } from "../helpers/sso-sign-in";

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
  username: string;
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

const PRIMARY = { readFrom: ReadFrom.Primary };

export class LdapSignInService implements TLdapSignInService {
  constructor(
    private readonly ldapConfigStore: TLdapConfigStore,
    private readonly ldapGroupMapStore: TLdapGroupMapStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly orgMembershipService: TOrgMembershipService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly organizationsService: TOrganizationsService,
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
      throw new Error("Generated LDAP search filter is invalid.");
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
    const loginPolicy = await this.instanceConfigService.getLoginPolicy();
    if (!loginPolicy.allows(LoginMethod.LDAP)) {
      throw new PermissionDeniedError({ message: "Login with LDAP is disabled by administrator." });
    }

    const domainOwned = await assertEmailDomainOwned(this.verifiedEmailDomains, { email, orgId });
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);

    const ref = { aliasType: UserAliasType.LDAP, externalId, orgId };
    const account = await this.federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const organization = await this.organizationsService.findRootOrganization(orgId);
    if (!organization) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

    // The instance-level trustLdapEmails flag is a server admin's own decision to skip verification and is kept apart
    // from the IdP's authority.
    const isIdpAuthoritative = isIdpAuthoritativeForDomain({ isAuthEnforced: organization.authEnforced, domainOwned });
    const skipEmailVerification = isIdpAuthoritative || loginPolicy.trustsLdapEmails();

    // The existing user's stored address must be on the org's domains too, so an alias can't carry the sign-in into
    // an account another org's domain owns.
    if (account.alias && account.user) {
      await assertEmailDomainOwned(this.verifiedEmailDomains, { email: account.user.username, orgId });
    }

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

      const config = await this.ldapConfigStore.findInOrg({ id: ldapConfigId, orgId }, PRIMARY);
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

    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    const decrypt = (cipherTextBlob: Buffer | null | undefined) =>
      cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "";
    const record = config.toJSON();

    return {
      id: record.id,
      organization: record.orgId,
      isActive: record.isActive,
      url: record.url,
      bindDN: decrypt(record.encryptedLdapBindDN),
      bindPass: decrypt(record.encryptedLdapBindPass),
      uniqueUserAttribute: record.uniqueUserAttribute,
      searchBase: record.searchBase,
      searchFilter: record.searchFilter,
      groupSearchBase: record.groupSearchBase,
      groupSearchFilter: record.groupSearchFilter,
      caCert: decrypt(record.encryptedLdapCaCertificate),
      clientCertificate: decrypt(record.encryptedLdapClientCertificate),
      clientKeyCertificate: decrypt(record.encryptedLdapClientKeyCertificate)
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
    const groupMaps = await this.ldapGroupMapStore.listByConfigId(ldapConfigId, PRIMARY);
    const mappedGroupIds = new Set(groupMaps.map((groupMap) => groupMap.groupId));

    // cn equality in LDAP is case-insensitive (caseIgnoreMatch).
    const userLdapGroupCns = new Set(groups.map((group) => group.cn.toLowerCase()));
    const groupIdsToBePartOf = new Set(
      groupMaps
        .filter((groupMap) => userLdapGroupCns.has(groupMap.ldapGroupCN.toLowerCase()))
        .map((groupMap) => groupMap.groupId)
    );

    const orgGroupsById = new Map<string, { id: string; orgId: string; slug: string }>(
      (await this.groupManagementService.listOrgGroups(orgId, PRIMARY))
        .filter((group) => group.orgId === orgId)
        .map((group) => [group.id, group])
    );
    const groupsToBePartOf = [...groupIdsToBePartOf].flatMap((groupId) => orgGroupsById.get(groupId) ?? []);
    const groupsCurrentlyPartOf = (await this.groupService.findUserGroupsInOrg({ orgId, userId }, PRIMARY)).filter(
      (group) => group.orgId === orgId && mappedGroupIds.has(group.id)
    );
    const currentGroupIds = new Set(groupsCurrentlyPartOf.map((group) => group.id));

    await this.transactionRunner.run(async ({ tx }) => {
      const memberships = this.userGroupMemberships.within(tx);
      for (const group of groupsToBePartOf) {
        if (!currentGroupIds.has(group.id)) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.addUsers({
            group: { id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug },
            userIds: [userId],
            strict: true
          });
        }
      }

      for (const group of groupsCurrentlyPartOf) {
        if (!groupIdsToBePartOf.has(group.id)) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.removeUsers({
            group: { id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug },
            userIds: [userId],
            strict: true
          });
        }
      }
    });
  }
}
