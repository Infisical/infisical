import { OrganizationActionScope } from "@app/db/schemas";
import { Actor, TActorContextBase } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, ExternalSystemError } from "@app/domains/lib/errors";
import { OrgMembershipState, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  MfaPolicy,
  TFederatedAccountService,
  TSessionService,
  TUserService,
  User,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { userPrincipal } from "@app/lib/auth/principal";

import { DelegatedGrant } from "../../models/delegated-grant";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../../models/oauth-grant-refused-error";
import { OauthIssuanceFailedError } from "../../models/oauth-issuance-failed-error";
import { TokenLifetimes } from "../../models/token-lifetimes";
import { TOauthAuthorizationStore, TOauthClientStore, TSubjectTokenVerifier } from "../dependencies";
import { authenticateOauthClient, TClientCredentials } from "../helpers/client-authentication";
import { assertOauthOrg } from "../helpers/oauth-org";
import { findOrCreateSharedSession } from "../helpers/shared-session";
import { TOauthTokenServiceConfig } from "../oauth-tokens/service";

// The caller records this once the token is issued.
export type TSubjectTokenExchangeAudit = {
  orgId: string;
  user: { id: string; email: string | null; username: string };
  client: { id: string; clientId: string; name: string };
  subjectExternalId: string;
  tokenVersionId: string;
};

export type TExchangedToken = { accessToken: string; expiresIn: number; audit: TSubjectTokenExchangeAudit };

export type TOauthTokenExchangeService = {
  // RFC 8693: an access token for the user an OIDC token from the org's identity provider identifies.
  exchangeSubjectToken(input: TClientCredentials & { subjectToken: string; ip: string }): Promise<TExchangedToken>;
};

export class OauthTokenExchangeService implements TOauthTokenExchangeService {
  constructor(
    private readonly oauthClientStore: TOauthClientStore,
    private readonly oauthAuthorizationStore: TOauthAuthorizationStore,
    private readonly organizationsService: TOrganizationsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly userService: TUserService,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly sessionService: TSessionService,
    private readonly subjectTokenVerifier: Pick<TSubjectTokenVerifier, "verifySubjectToken">,
    private readonly config: TOauthTokenServiceConfig
  ) {}

  // With no redirect URI, PKCE or browser session to anchor trust on, the audience check is all that stops any token
  // the issuer signed being replayed here.
  async exchangeSubjectToken({
    subjectToken,
    ip,
    ...credentials
  }: TClientCredentials & { subjectToken: string; ip: string }): Promise<TExchangedToken> {
    const client = await authenticateOauthClient(this.oauthClientStore, credentials);
    client.assertGrantEnabled(OauthGrantType.TokenExchange);

    const audience = client.tokenExchangeAudience;
    if (!audience) {
      throw new OauthIssuanceFailedError({
        message:
          "This application has no token exchange audience configured, so subject tokens cannot be verified. Set one on the application under Organization Settings > OAuth Applications."
      });
    }

    const org = await assertOauthOrg(this.organizationsService, client.orgId);
    const { subject } = await this.verifySubjectToken({ orgId: org.id, subjectToken, expectedAudience: audience });

    const user = await this.findExchangeableUser(org.id, subject);
    await this.assertExchangeableMember(client.orgId, user);

    const exchangeActor = await this.actorContextService.forSession({
      principal: userPrincipal(user, AuthMethod.OIDC),
      orgId: client.orgId
    });
    await this.orgPermissionService.getOrgPermission({
      actor: exchangeActor,
      scope: OrganizationActionScope.ParentOrganization
    });

    if (MfaPolicy.forOrg(org).isRequiredFor(user) && !client.tokenExchangeIdpSatisfiesMfa) {
      throw new AuthenticationRefusedError({
        message:
          "Multi-factor authentication is required for this user, and this application has not been marked as relying on an identity provider that enforces it. An organization admin can enable that on the application under Organization Settings > OAuth Applications."
      });
    }

    const session = await findOrCreateSharedSession(this.sessionService, this.oauthAuthorizationStore, {
      userId: user.id,
      ip,
      userAgent: client.sessionUserAgent
    });

    // The client was read off a replica; a rotation or a withdrawn grant committed meanwhile must still stop this token.
    const current = await this.oauthClientStore.findForUpdate(client.id);
    if (client.hasLostAuthority(current, OauthGrantType.TokenExchange)) {
      await this.sessionService.revokeSessionsByUserAgent(client.sessionUserAgent);
      throw new OauthGrantRefusedError(
        OauthGrantRefusalCode.InvalidClient,
        "This application's credentials or configuration changed while the token was being issued. Retry with the application's current client secret."
      );
    }

    const lifetimes = TokenLifetimes.resolve({
      instanceAccessTokenLifetime: this.config.accessTokenLifetime,
      instanceRefreshTokenLifetime: this.config.refreshTokenLifetime,
      clientAccessTokenTtl: client.accessTokenTTL,
      orgUserTokenExpiration: org.userTokenExpiration
    });

    const grant = DelegatedGrant.fromTokenExchange({
      userId: user.id,
      orgId: client.orgId,
      idpSatisfiesMfa: client.tokenExchangeIdpSatisfiesMfa
    });
    const { accessToken } = this.sessionService.issueDelegatedTokens({
      claims: grant.claimsFor({ clientId: client.clientId, sessionId: session.id }),
      access: { version: session.accessVersion, expiresIn: lifetimes.accessTokenExpiresIn }
    });

    return {
      accessToken,
      expiresIn: lifetimes.accessTokenExpiresInSeconds,
      audit: {
        orgId: client.orgId,
        user: { id: user.id, email: user.email, username: user.username },
        client: { id: client.id, clientId: client.clientId, name: client.name },
        subjectExternalId: subject,
        tokenVersionId: session.id
      }
    };
  }

  // A verifier fault is the org's config or IdP, which the caller can't fix, so its message is passed on.
  private async verifySubjectToken(input: { orgId: string; subjectToken: string; expectedAudience: string }) {
    try {
      return await this.subjectTokenVerifier.verifySubjectToken(input);
    } catch (error) {
      if (error instanceof ExternalSystemError) {
        throw new OauthIssuanceFailedError({ message: error.message, cause: error });
      }
      throw error;
    }
  }

  private async findExchangeableUser(orgId: string, subject: string): Promise<User> {
    const alias = await this.federatedAccountService.findAlias({
      externalId: subject,
      orgId,
      aliasType: UserAliasType.OIDC
    });

    if (!alias) {
      throw new AuthenticationRefusedError({
        message:
          "The user this token identifies has not signed in to Infisical through your organization's OIDC SSO yet. They need to complete a browser sign-in once before an application can act on their behalf."
      });
    }

    if (!alias.isEmailVerified) {
      throw new AuthenticationRefusedError({
        message:
          "The user this token identifies has not verified their identity with your organization's OIDC SSO. They need to complete a browser sign-in once before an application can act on their behalf."
      });
    }

    const user = await this.userService.findUser(alias.userId);
    if (!user) {
      throw new AuthenticationRefusedError({
        message: "The user this token identifies no longer has an Infisical account."
      });
    }

    if (!user.isAccepted) {
      throw new AuthenticationRefusedError({
        message: "The user this token identifies has not completed Infisical account setup."
      });
    }

    if (user.isLocked()) {
      throw new AuthenticationRefusedError({
        message:
          "The Infisical account for the user this token identifies is locked, so an application cannot act on their behalf. They can unlock it by resetting their password."
      });
    }

    return user;
  }

  private async assertExchangeableMember(orgId: string, user: User): Promise<void> {
    const membership = await this.membershipService.findEffectiveOrgMembership({
      actor: Actor.user(user.id),
      orgId,
      anyStatus: true
    });

    if (!membership) {
      throw new AuthenticationRefusedError({
        message: "The user this token identifies is not a member of this application's organization."
      });
    }

    if (OrgMembershipState.of(membership).isPendingInvitation) {
      throw new AuthenticationRefusedError({
        message:
          "The user this token identifies has been invited to this application's organization but has not joined it yet."
      });
    }

    if (!membership.isActive) {
      throw new AuthenticationRefusedError({
        message:
          "The membership of the user this token identifies has been deactivated in this organization, so an application cannot act on their behalf."
      });
    }
  }
}
