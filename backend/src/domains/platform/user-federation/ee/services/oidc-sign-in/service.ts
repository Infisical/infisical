import { Client, Issuer } from "openid-client";

import { OrganizationActionScope, OrgMembershipStatus } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import {
  TFederatedAccountService,
  TProviderSession,
  TSignInAudit,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { OIDCConfigurationType } from "@app/ee/services/oidc/oidc-config-types";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { sanitizeEmail, validateEmail } from "@app/lib/validator/validate-email";
import type { TIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

import {
  TOidcClient,
  TOidcConfigStore,
  TUserFederationEeStores,
  TUserGroupMemberships,
  TVerifiedEmailDomains
} from "../dependencies";
import { resolveOidcGroupMembershipChanges } from "../helpers/oidc-group-memberships";
import { assertEmailDomainOwned, isIdpAuthoritativeForDomain } from "../helpers/sso-sign-in";

const PRIMARY = { readFrom: ReadFrom.Primary };

// What an OIDC sign-in needs from the org's config once the client is built: the claims it admits and maps.
export type TOidcLoginSettings = {
  allowedEmailDomains: string | null | undefined;
  manageGroupMemberships: boolean | null | undefined;
  mfaClaimName: string | null | undefined;
  mfaAmrValues: string[] | null | undefined;
};

// The org's identity provider client for one login, built from its active config.
export type TOidcLoginClient = {
  client: Client;
  supportsPKCE: boolean;
  org: { id: string; name: string };
  settings: TOidcLoginSettings;
};

export type TOidcSignInInput = {
  externalId: string;
  email: string;
  firstName: string;
  lastName?: string;
  orgId: string;
  ip: string;
  userAgent: string;
  callbackPort?: string;
  groups?: string[];
  manageGroupMemberships?: boolean | null;
  idpMfa?: TIdpMfaSignal;
};

export type TOidcSignIn = TProviderSession & {
  userId: string;
  // Set when this sign-in created the account, for the caller's sign-up telemetry.
  newUser: { username: string; email: string } | null;
};

export type TOidcSignInService = {
  // Resolves the org a login names, by a verified email domain or a root org's slug, and builds the client for its
  // active config, fetching the issuer's discovery document when the config names one.
  buildLoginClient(input: { identifier: string; identifierType: "domain" | "orgSlug" }): Promise<TOidcLoginClient>;
  signIn(input: TOidcSignInInput): Promise<TOidcSignIn>;
  // For an org member: whether the org's active config manages group memberships.
  isManageGroupMembershipsEnabled(input: { actor: TActorContext; orgId: string }): Promise<boolean>;
};

const LOGIN_REFUSED = "Failed to authenticate with OIDC SSO";

export class OidcSignInService implements TOidcSignInService {
  constructor(
    private readonly oidcConfigStore: TOidcConfigStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly federatedAccountService: Pick<
      TFederatedAccountService,
      "findExternalAccount" | "resolveExternalAccount" | "signInWithExternalAccount"
    >,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getLoginPolicy">,
    private readonly organizationsService: Pick<
      TOrganizationsService,
      "findOrganization" | "findRootOrganization" | "findRootOrganizationBySlug"
    >,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly verifiedEmailDomains: TVerifiedEmailDomains,
    private readonly usageMeteringService: Pick<TUsageMeteringService, "syncSeats">,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly groupManagementService: Pick<TGroupManagementService, "listOrgGroups">,
    private readonly groupService: Pick<TGroupService, "findUserGroupsInOrg">,
    private readonly userGroupMemberships: Pick<TUserGroupMemberships, "within">,
    private readonly oidcClient: Pick<TOidcClient, "discoverIssuer" | "secureIssuer" | "createClient">,
    // SITE_URL: the identity provider redirects back to it.
    private readonly siteUrl: string | undefined
  ) {}

  async buildLoginClient({
    identifier,
    identifierType
  }: {
    identifier: string;
    identifierType: "domain" | "orgSlug";
  }): Promise<TOidcLoginClient> {
    let resolvedOrgId: string;
    if (identifierType === "domain") {
      const orgId = await this.verifiedEmailDomains.findVerifiedDomainOrgId(identifier);
      if (!orgId) throw new PermissionDeniedError({ message: LOGIN_REFUSED });
      resolvedOrgId = orgId;
    } else {
      const org = await this.organizationsService.findRootOrganizationBySlug(identifier);
      if (!org) throw new PermissionDeniedError({ message: LOGIN_REFUSED });
      resolvedOrgId = org.id;
    }

    const config = await this.oidcConfigStore.findByOrgId(resolvedOrgId);
    if (!config) throw new EntityNotFoundError({ message: "Failed to find OIDC SSO data" });
    if (!config.isActive) throw new PermissionDeniedError({ message: LOGIN_REFUSED });
    const org = await this.organizationsService.findOrganization(resolvedOrgId);
    if (!org) throw new PermissionDeniedError({ message: LOGIN_REFUSED });

    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    const decrypt = (cipherTextBlob: Buffer | null) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "");
    const record = config.toJSON();

    let issuer: Issuer;
    if (record.configurationType === OIDCConfigurationType.DISCOVERY_URL) {
      if (!record.discoveryURL) {
        throw new RuleViolationError({ message: "OIDC not configured correctly" });
      }
      issuer = await this.oidcClient.discoverIssuer(record.discoveryURL);
    } else {
      if (
        !record.issuer ||
        !record.authorizationEndpoint ||
        !record.jwksUri ||
        !record.tokenEndpoint ||
        !record.userinfoEndpoint
      ) {
        throw new RuleViolationError({ message: "OIDC not configured correctly" });
      }
      issuer = new Issuer({
        issuer: record.issuer,
        authorization_endpoint: record.authorizationEndpoint,
        jwks_uri: record.jwksUri,
        token_endpoint: record.tokenEndpoint,
        userinfo_endpoint: record.userinfoEndpoint
      });
    }

    await this.oidcClient.secureIssuer(issuer);

    const client = this.oidcClient.createClient(issuer, {
      client_id: decrypt(record.encryptedOidcClientId),
      client_secret: decrypt(record.encryptedOidcClientSecret),
      redirect_uris: [`${this.siteUrl}/api/v1/sso/oidc/callback`],
      id_token_signed_response_alg: record.jwtSignatureAlgorithm
    });

    const codeChallengeMethods = client.issuer.metadata.code_challenge_methods_supported;
    const supportsPKCE = Array.isArray(codeChallengeMethods) && codeChallengeMethods.includes("S256");

    return {
      client,
      supportsPKCE,
      org: { id: org.id, name: org.name },
      settings: {
        allowedEmailDomains: record.allowedEmailDomains,
        manageGroupMemberships: record.manageGroupMemberships,
        mfaClaimName: record.mfaClaimName,
        mfaAmrValues: record.mfaAmrValues
      }
    };
  }

  async signIn({
    email,
    externalId,
    firstName,
    lastName,
    orgId,
    ip,
    userAgent,
    callbackPort,
    groups = [],
    manageGroupMemberships,
    idpMfa
  }: TOidcSignInInput): Promise<TOidcSignIn> {
    const loginPolicy = await this.instanceConfigService.getLoginPolicy();
    if (!loginPolicy.allows(LoginMethod.OIDC)) {
      throw new PermissionDeniedError({ message: "Login with OIDC is disabled by administrator." });
    }

    const domainOwned = await assertEmailDomainOwned(this.verifiedEmailDomains, { email, orgId });
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);

    const ref = { aliasType: UserAliasType.OIDC, externalId, orgId };
    const account = await this.federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const organization = await this.organizationsService.findRootOrganization(orgId);
    if (!organization) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

    const isIdpAuthoritative = isIdpAuthoritativeForDomain({ isAuthEnforced: organization.authEnforced, domainOwned });

    // The existing user's stored address must be on the org's domains too, so an alias can't carry the sign-in into
    // an account another org's domain owns.
    if (account.alias && account.user) {
      await assertEmailDomainOwned(this.verifiedEmailDomains, { email: account.user.username, orgId });
    }

    const rootOrgId = organization.rootOrgId || orgId;
    // A stale, still-unverified alias may point at another user's account, so the port writes nothing to it and the
    // group mapping below skips it until the IdP proves control of it (the email-verification fallback issues no
    // session). Provisioning may have made a placeholder keyed on the IdP identifier instead of the mailbox; the port
    // adopts it rather than stranding what it was granted on an account nobody can sign in to.
    const resolution = await this.federatedAccountService.resolveExternalAccount({
      ref,
      expectedAliasId: account.alias?.id ?? null,
      email: sanitizedEmail,
      firstName,
      lastName,
      mailboxTrust: isIdpAuthoritative,
      newUser: { authMethods: [] },
      newAlias: { orgId },
      fillMissingName: true,
      adoptPlaceholder: { orgId, rootOrgId },
      admission: {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: UserAliasType.OIDC,
        inviteEmail: account.alias ? undefined : sanitizedEmail
      },
      skipWritesWhenStale: true
    });

    const audits: TSignInAudit[] = [...resolution.audits];
    try {
      const { user } = resolution;
      if (manageGroupMemberships && !resolution.isStale) {
        await this.syncUserGroups(
          { userId: user.id, userEmail: user.email ?? user.username, orgId, rootOrgId, groups },
          audits
        );
      }

      await this.usageMeteringService.syncSeats(organization.id);

      const config = await this.oidcConfigStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
      if (config) {
        config.recordUse();
        await this.oidcConfigStore.saveLastUsed(config);
      }

      // The IdP is authoritative for identity in an org that enforces SSO, so the account is verified and a mailbox or
      // name changed there is carried onto it rather than left to go stale.
      const {
        user: signedIn,
        alias: _alias,
        ...session
      } = await this.federatedAccountService.signInWithExternalAccount({
        account: resolution,
        email: sanitizedEmail,
        authMethod: AuthMethod.OIDC,
        organizationId: organization.id,
        markVerified: isIdpAuthoritative,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true,
        verificationMailFailure: {
          name: "OidcAuthError",
          messagePrefix:
            "Error sending email confirmation code for user registration - contact the Infisical instance admin. "
        },
        ip,
        userAgent,
        callbackPort: callbackPort ? Number(callbackPort) : undefined,
        idpMfa
      });

      return {
        ...session,
        audits: [...audits, ...session.audits],
        userId: signedIn.id,
        newUser: resolution.isNewUser ? { username: user.username, email: user.email ?? "" } : null
      };
    } catch (error) {
      throw withSignInAudits(error, audits);
    }
  }

  async isManageGroupMembershipsEnabled({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<boolean> {
    await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    const config = await this.oidcConfigStore.findActiveByOrgId(orgId);
    return Boolean(config?.managesGroupMemberships);
  }

  // Makes the user's groups in the org match the groups claim, one membership change per transaction, and adds the
  // platform audits for the changes to `audits` as they are made, so a later failure still reports them.
  private async syncUserGroups(
    {
      userId,
      userEmail,
      orgId,
      rootOrgId,
      groups
    }: {
      userId: string;
      userEmail: string;
      orgId: string;
      rootOrgId: string;
      groups: string[];
    },
    audits: TSignInAudit[]
  ): Promise<void> {
    // The primary, as SAML and LDAP group sync read (legacy OIDC read the replica): a strict add or remove computed
    // from a lagging replica fails the sign-in.
    const userGroups = await this.groupService.findUserGroupsInOrg({ orgId, userId }, PRIMARY);
    const orgGroups = await this.groupManagementService.listOrgGroups(orgId, PRIMARY);

    const { groupsToAddUserTo, groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
      idpGroups: groups,
      userGroupMemberships: userGroups.map((group) => ({ groupId: group.id, groupName: group.name })),
      orgGroups
    });

    const platformAudit = (event: TSignInAudit["event"]): TSignInAudit => ({
      orgId,
      principal: null,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event
    });

    for (const group of groupsToAddUserTo) {
      // eslint-disable-next-line no-await-in-loop
      await this.transactionRunner.run(({ tx }) =>
        this.userGroupMemberships.within(tx).addUsers({
          group: { id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug },
          userIds: [userId],
          strict: true
        })
      );
    }
    if (groupsToAddUserTo.length) {
      audits.push(
        platformAudit({
          type: EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_ASSIGN_USER,
          metadata: {
            userId,
            userEmail,
            assignedToGroups: groupsToAddUserTo.map(({ id, name }) => ({ id, name })),
            userGroupsClaim: groups
          }
        })
      );
    }

    for (const group of groupsToRemoveUserFrom) {
      // eslint-disable-next-line no-await-in-loop
      await this.transactionRunner.run(({ tx }) =>
        this.userGroupMemberships.within(tx).removeUsers({
          group: { id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug },
          userIds: [userId],
          strict: true
        })
      );
    }
    if (groupsToRemoveUserFrom.length) {
      audits.push(
        platformAudit({
          type: EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_REMOVE_USER,
          metadata: {
            userId,
            userEmail,
            removedFromGroups: groupsToRemoveUserFrom.map(({ id, name }) => ({ id, name })),
            userGroupsClaim: groups
          }
        })
      );
    }
  }
}
