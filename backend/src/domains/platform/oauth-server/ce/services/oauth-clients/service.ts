import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthClient, TOauthClientChange } from "../../models/oauth-client";
import { TokenLifetimes } from "../../models/token-lifetimes";
import { TOauthClientStore, TOauthServerStores, TSubjectTokenVerifier } from "../dependencies";
import { assertOauthOrg } from "../helpers/oauth-org";

export type TOauthClientServiceConfig = {
  // JWT_AUTH_LIFETIME: no application issues access tokens that outlive a login session.
  accessTokenLifetime: string;
  // SALT_ROUNDS, for the client secret's hash.
  saltRounds: number;
};

export type TCreateOauthClientInput = {
  actor: TActorContext;
  name: string;
  description?: string;
  grantTypes: OauthGrantType[];
  redirectUris: string[];
  requirePkce?: boolean;
  accessTokenTTL?: number;
  tokenExchangeAudience?: string;
  tokenExchangeIdpSatisfiesMfa?: boolean;
};

export type TUpdateOauthClientInput = { actor: TActorContext; clientDbId: string } & TOauthClientChange;

// The secret is returned once, when it is made, and only its hash is kept.
export type TOauthClientWithSecret = { client: OauthClient; clientSecret: string };

export type TOauthClientService = {
  createClient(input: TCreateOauthClientInput): Promise<TOauthClientWithSecret>;
  listClients(actor: TActorContext): Promise<OauthClient[]>;
  getClient(input: { actor: TActorContext; clientDbId: string }): Promise<OauthClient>;
  // Revokes the client's sessions when the change takes back token exchange trust it held.
  updateClient(input: TUpdateOauthClientInput): Promise<OauthClient>;
  // Revokes the client's sessions.
  deleteClient(input: { actor: TActorContext; clientDbId: string }): Promise<OauthClient>;
  // Revokes the client's sessions when it exchanges tokens: the old secret could have minted them.
  rotateClientSecret(input: { actor: TActorContext; clientDbId: string }): Promise<TOauthClientWithSecret>;
};

const clientNotFound = (clientDbId: string) =>
  new EntityNotFoundError({ message: `OAuth client with ID '${clientDbId}' not found` });

// A change that takes back what a client could do revokes its sessions in the same transaction, since a retry would
// find nothing left to revoke for.
export class OauthClientService implements TOauthClientService {
  constructor(
    private readonly oauthClientStore: TOauthClientStore,
    private readonly transactionRunner: TTransactionRunner<TOauthServerStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService,
    private readonly subjectTokenVerifier: Pick<TSubjectTokenVerifier, "findSubjectTokenVerificationBlocker">,
    private readonly sessionService: TSessionService,
    private readonly licenseService: Pick<TLicenseService, "getResourceLimits">,
    private readonly config: TOauthClientServiceConfig
  ) {}

  async createClient({ actor, ...input }: TCreateOauthClientInput): Promise<TOauthClientWithSecret> {
    await this.assertClientPermission(actor, OrgPermissionActions.Create);
    this.assertAccessTokenTtl(input.accessTokenTTL);

    if (OauthClient.registersTokenExchange(input.grantTypes)) {
      await this.assertSsoPermission(actor, "register an OAuth application that uses token exchange");
    }

    const { clientSecret, clientSecretHash, clientSecretPrefix } = await this.generateSecret();
    const client = OauthClient.register({ ...input, orgId: actor.org.id, clientSecretHash, clientSecretPrefix });
    if (client.usesTokenExchange) await this.assertOrgCanVerifySubjectTokens(actor.org.id);

    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    if (limits.max(ResourceLimit.OauthClientsPerOrg) !== null) {
      const used = await this.oauthClientStore.countInOrgTree(actor.org.rootOrgId, { readFrom: ReadFrom.Primary });
      limits.assertWithin({
        limit: ResourceLimit.OauthClientsPerOrg,
        used,
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} OAuth applications. Delete OAuth applications you no longer use before creating another.`
      });
    }

    return { client: await this.oauthClientStore.insert(client), clientSecret };
  }

  async listClients(actor: TActorContext): Promise<OauthClient[]> {
    await this.assertClientPermission(actor, OrgPermissionActions.Read);
    return this.oauthClientStore.listByOrgId(actor.org.id);
  }

  async getClient({ actor, clientDbId }: { actor: TActorContext; clientDbId: string }): Promise<OauthClient> {
    await this.assertClientPermission(actor, OrgPermissionActions.Read);
    return this.findOrgClient(clientDbId, actor.org.id);
  }

  async updateClient({ actor, clientDbId, ...change }: TUpdateOauthClientInput): Promise<OauthClient> {
    await this.assertClientPermission(actor, OrgPermissionActions.Edit);
    this.assertAccessTokenTtl(change.accessTokenTTL);

    const client = await this.findOrgClient(clientDbId, actor.org.id);
    const touchesTrust = client.touchesTokenExchangeTrust(change);
    if (touchesTrust) {
      await this.assertSsoPermission(actor, "change the token exchange configuration of an OAuth application");
    }
    client.reconfigure(change);
    if (touchesTrust) await this.assertOrgCanVerifySubjectTokens(actor.org.id);

    // Reapplied to the locked row: the save writes every configuration column, so a change committed since the read
    // above would otherwise be undone.
    return this.transactionRunner.run(async ({ stores: { oauthClientStore }, tx }) => {
      const current = await oauthClientStore.findForUpdate(client.id);
      if (!current) throw clientNotFound(clientDbId);
      const { withdrewTokenExchangeTrust } = current.reconfigure(change);
      const saved = await oauthClientStore.saveConfiguration(current);
      if (!saved) throw clientNotFound(clientDbId);
      if (withdrewTokenExchangeTrust) {
        await this.sessionService.within(tx).revokeSessionsByUserAgent(saved.sessionUserAgent);
      }
      return saved;
    });
  }

  async deleteClient({ actor, clientDbId }: { actor: TActorContext; clientDbId: string }): Promise<OauthClient> {
    await this.assertClientPermission(actor, OrgPermissionActions.Delete);
    const client = await this.findOrgClient(clientDbId, actor.org.id);

    return this.transactionRunner.run(async ({ stores: { oauthClientStore }, tx }) => {
      const deleted = await oauthClientStore.delete(client.id);
      if (!deleted) throw clientNotFound(clientDbId);
      await this.sessionService.within(tx).revokeSessionsByUserAgent(deleted.sessionUserAgent);
      return deleted;
    });
  }

  async rotateClientSecret({
    actor,
    clientDbId
  }: {
    actor: TActorContext;
    clientDbId: string;
  }): Promise<TOauthClientWithSecret> {
    await this.assertClientPermission(actor, OrgPermissionActions.Edit);
    const client = await this.findOrgClient(clientDbId, actor.org.id);

    const { usesTokenExchange } = client;
    if (usesTokenExchange) {
      await this.assertSsoPermission(actor, "rotate the secret of an OAuth application that uses token exchange");
    }

    const { clientSecret, clientSecretHash, clientSecretPrefix } = await this.generateSecret();
    client.rotateSecret({ clientSecretHash, clientSecretPrefix });
    const updated = await this.transactionRunner.run(async ({ stores: { oauthClientStore }, tx }) => {
      const saved = await oauthClientStore.saveSecret(client);
      if (!saved) throw clientNotFound(clientDbId);
      if (usesTokenExchange) await this.sessionService.within(tx).revokeSessionsByUserAgent(saved.sessionUserAgent);
      return saved;
    });
    return { client: updated, clientSecret };
  }

  private async assertClientPermission(actor: TActorContext, action: OrgPermissionActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action, subject: OrgPermissionSubjects.OauthClients });
  }

  // Token exchange turns external tokens into Infisical user tokens, so setting it up changes the org's federation
  // posture. `action` goes in the error because it's not obvious why an OAuth change wants SSO permission.
  private async assertSsoPermission(actor: TActorContext, action: string): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });

    if (permission.cannot({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso })) {
      throw new PermissionDeniedError({
        message: `You do not have permission to ${action}. Applications using the '${OauthGrantType.TokenExchange}' grant turn tokens from your organization's identity provider into Infisical user tokens, so managing them also requires permission to edit the organization's SSO configuration.`
      });
    }
  }

  private assertAccessTokenTtl(accessTokenTTL: number | undefined): void {
    OauthClient.assertAccessTokenTtlWithin(accessTokenTTL, TokenLifetimes.toSeconds(this.config.accessTokenLifetime));
  }

  // Without a live OIDC config there's nothing to verify subject tokens against. Failing when the application is set
  // up puts the message in front of the admin who can fix it.
  private async assertOrgCanVerifySubjectTokens(orgId: string): Promise<void> {
    await assertOauthOrg(this.organizationsService, orgId);
    const blocker = await this.subjectTokenVerifier.findSubjectTokenVerificationBlocker(orgId);
    if (blocker) throw new RuleViolationError({ message: blocker });
  }

  private async findOrgClient(clientDbId: string, orgId: string): Promise<OauthClient> {
    const client = await this.oauthClientStore.findByIdInOrg(clientDbId, orgId);
    if (!client) throw clientNotFound(clientDbId);
    return client;
  }

  private async generateSecret() {
    const clientSecret = crypto.randomBytes(32).toString("hex");
    const clientSecretHash = await crypto.hashing().createHash(clientSecret, this.config.saltRounds);
    return { clientSecret, clientSecretHash, clientSecretPrefix: clientSecret.slice(0, 4) };
  }
}
