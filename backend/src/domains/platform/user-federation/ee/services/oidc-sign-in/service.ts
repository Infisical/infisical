import { Client, Issuer } from "openid-client";

import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TGroupManagementService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProviderSession, TSignInAudit, UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import type { TIdpMfaSignal } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { OIDCConfigurationType } from "../../models/sso-config-fields";
import { TOidcClient, TOidcConfigStore, TUserGroupMemberships, TVerifiedEmailDomains } from "../dependencies";
import { resolveOidcGroupMembershipChanges } from "../helpers/oidc-group-memberships";
import { orgCipher } from "../helpers/org-cipher";
import { SsoSignInFlow } from "../helpers/sso-sign-in";
import { toUserGroupRef } from "../helpers/user-group-ref";

// What an OIDC sign-in needs from the org's config once the client is built: the claims it admits and maps.
export type TOidcLoginSettings = {
  allowsEmail: (email: string) => boolean;
  manageGroupMemberships: boolean | null | undefined;
  mfaClaimName: string | null | undefined;
  mfaAmrValues: string[] | null | undefined;
  trustsAssertedEmails: boolean;
  groupsClaimName: string;
  scope: string;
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
  trustsAssertedEmails?: boolean;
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
    private readonly signInFlow: SsoSignInFlow,
    private readonly organizationsService: Pick<
      TOrganizationsService,
      "findRootOrganizationBySlug" | "findOrganization"
    >,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly verifiedEmailDomains: Pick<TVerifiedEmailDomains, "findVerifiedDomainOrgId">,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly groupManagementService: TGroupManagementService,
    private readonly groupService: TGroupService,
    private readonly userGroupMemberships: TUserGroupMemberships,
    private readonly oidcClient: Pick<TOidcClient, "discoverIssuer" | "secureIssuer" | "createClient">,
    // SITE_URL: the identity provider redirects back to it.
    private readonly siteUrl: string | undefined,
    private readonly config: { isCloud: boolean }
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

    const { decrypt } = await orgCipher(this.kmsDataKeyService, config.orgId);
    const record = config.toJSON();

    let issuer: Issuer;
    if (record.configurationType === OIDCConfigurationType.DISCOVERY_URL) {
      if (!record.discoveryURL) {
        throw new RuleViolationError({ message: "OIDC not configured correctly" });
      }
      issuer = await this.oidcClient.discoverIssuer(record.discoveryURL, config.orgId);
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
        allowsEmail: (email) => config.allowsEmail(email),
        manageGroupMemberships: record.manageGroupMemberships,
        mfaClaimName: record.mfaClaimName,
        mfaAmrValues: record.mfaAmrValues,
        trustsAssertedEmails: config.trustsAssertedEmails(!this.config.isCloud),
        groupsClaimName: config.groupsClaim,
        scope: config.scope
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
    trustsAssertedEmails,
    idpMfa
  }: TOidcSignInInput): Promise<TOidcSignIn> {
    const start = await this.signInFlow.begin({
      loginMethod: LoginMethod.OIDC,
      disabledMessage: "Login with OIDC is disabled by administrator.",
      aliasType: UserAliasType.OIDC,
      externalId,
      email,
      orgId
    });

    const { rootId: rootOrgId } = start.organization;
    const skipEmailVerification = start.isIdpAuthoritative || Boolean(trustsAssertedEmails);
    // Provisioning may have made a placeholder keyed on the IdP identifier instead of the mailbox; the port adopts it
    // rather than stranding what it was granted on an account nobody can sign in to.
    const { resolution, user, session } = await this.signInFlow.complete(start, {
      firstName,
      lastName,
      mailboxTrust: skipEmailVerification,
      newAlias: { orgId },
      adoptPlaceholder: { orgId, rootOrgId },
      inviteEmail: start.account.alias ? undefined : start.sanitizedEmail,
      beforeSeatSync: async ({ resolution: { user: provisioned, isStale }, audits }) => {
        if (manageGroupMemberships && !isStale) {
          await this.syncUserGroups(
            {
              userId: provisioned.id,
              userEmail: provisioned.email ?? provisioned.username,
              orgId,
              rootOrgId,
              groups
            },
            audits
          );
        }
      },
      afterSeatSync: async () => {
        const config = await this.oidcConfigStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
        if (config) {
          config.recordUse();
          await this.oidcConfigStore.saveLastUsed(config);
        }
      },
      session: {
        authMethod: AuthMethod.OIDC,
        // The IdP is authoritative in an org that enforces SSO, or the config trusts its emails: the account is verified.
        markVerified: skipEmailVerification,
        verificationMailFailure: {
          name: "OidcAuthError",
          messagePrefix:
            "Error sending email confirmation code for user registration - contact the Infisical instance admin. "
        },
        ip,
        userAgent,
        callbackPort: callbackPort ? Number(callbackPort) : undefined,
        idpMfa
      }
    });

    return {
      ...session,
      userId: user.id,
      newUser: resolution.isNewUser ? { username: resolution.user.username, email: resolution.user.email ?? "" } : null
    };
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
    // The primary, as SAML and LDAP group sync read: a strict add or remove computed from a lagging replica fails the
    // sign-in.
    const userGroups = await this.groupService.findUserGroupsInOrg({ orgId, userId }, { readFrom: ReadFrom.Primary });
    const orgGroups = await this.groupManagementService.listOrgGroups(orgId, { readFrom: ReadFrom.Primary });

    const { groupsToAddUserTo, groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
      idpGroups: groups,
      userGroupMemberships: userGroups.map((group) => ({ groupId: group.id, groupName: group.name })),
      orgGroups: orgGroups.map(({ group }) => group)
    });

    const platformAudit = (event: TSignInAudit["event"]): TSignInAudit => ({
      orgId,
      principal: null,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event
    });

    for (const group of groupsToAddUserTo) {
      // eslint-disable-next-line no-await-in-loop
      await this.userGroupMemberships.addUsers({
        group: toUserGroupRef(group, rootOrgId),
        userIds: [userId],
        strict: true
      });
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
      await this.userGroupMemberships.removeUsers({
        group: toUserGroupRef(group, rootOrgId),
        userIds: [userId],
        strict: true
      });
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
