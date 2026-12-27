import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  OrgPermissionKmipServerActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TResourceAuthMethodService,
  TResourceLoginService,
  TResourceTokenService,
  TSetAuthMethodInput,
  TSettableAuthMethod
} from "@app/domains/platform/resource-auth/ce/module";

import { TKmipServerStore, TKmipStores } from "../dependencies";
import { loadKmipServer } from "../helpers/load-kmip-server";
import { TKmipServerWithAuthMethod } from "../kmip-servers/service";

const INVALID_CREDENTIALS_MESSAGE = "Invalid kmip server credentials";

export type TSetKmipServerAuthMethod = Extract<
  TSetAuthMethodInput,
  { method: ResourceAuthMethodType.Aws | ResourceAuthMethodType.Token }
>;

// What the router records on the login audit log and sends back to the KMIP server.
export type TKmipServerLoginResult = {
  accessToken: string;
  kmipServerId: string;
  kmipServerName: string;
  orgId: string;
};

export type TKmipServerLoginService = {
  // A refused credential throws Resource Auth's AuthenticationRefusedError; its details carry the reason code, the
  // server and the org for the login-failed audit log.
  loginWithAws(input: {
    kmipServerId: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<TKmipServerLoginResult & { configId: string; principalArn: string; accountId: string }>;
  loginWithToken(input: { token: string }): Promise<TKmipServerLoginResult & { enrollmentTokenId: string }>;
  mintEnrollmentToken(input: {
    actor: TActorContext;
    kmipServerId: string;
  }): Promise<{ id: string; token: string; expiresAt: Date; kmipServerName: string }>;
  revokeAccess(input: {
    actor: TActorContext;
    kmipServerId: string;
  }): Promise<{ kmipServerName: string; method: `${TSettableAuthMethod}` }>;
  setAuthMethod(input: {
    actor: TActorContext;
    kmipServerId: string;
    authMethod: TSetKmipServerAuthMethod;
  }): Promise<TKmipServerWithAuthMethod>;
  // No permission check: the caller already loaded the server for the actor.
  canRevoke(kmipServer: { id: string; tokenVersion: number }): Promise<boolean>;
};

const resourceOf = (kmipServerId: string) => ({ type: ResourceType.Kmip, id: kmipServerId });

// The owner side of Resource Auth for KMIP servers: authorizes the caller, loads the server, asks Resource Auth to
// verify the credential, bumps the server's own tokenVersion and asks Resource Auth to sign.
export class KmipServerLoginService implements TKmipServerLoginService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmipStores>,
    private readonly kmipServerStore: TKmipServerStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly resourceAuthMethodService: TResourceAuthMethodService,
    private readonly resourceLoginService: TResourceLoginService,
    private readonly resourceTokenService: TResourceTokenService
  ) {}

  async loginWithAws({
    kmipServerId,
    iamHttpRequestMethod,
    iamRequestBody,
    iamRequestHeaders
  }: {
    kmipServerId: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }) {
    const kmipServer = await this.kmipServerStore.findById(kmipServerId);
    if (!kmipServer) throw new AuthenticationRefusedError({ message: INVALID_CREDENTIALS_MESSAGE });

    const verified = await this.resourceLoginService.verifyAws({
      resource: resourceOf(kmipServerId),
      orgId: kmipServer.orgId,
      resourceName: kmipServer.name,
      iamHttpRequestMethod,
      iamRequestBody,
      iamRequestHeaders
    });

    // A server deleted since it was loaded is answered like an unknown one.
    const bumped = await this.kmipServerStore.bumpTokenVersion(kmipServerId);
    if (!bumped) throw new AuthenticationRefusedError({ message: INVALID_CREDENTIALS_MESSAGE });
    return { ...this.signIn(bumped), ...verified };
  }

  // The token is consumed in the same transaction as the version bump, so a token can never be spent without the
  // bump that invalidates the access token it replaces.
  async loginWithToken({ token }: { token: string }) {
    const { resource, enrollmentTokenId } = await this.resourceLoginService.verifyEnrollmentToken({
      token,
      expectedResourceType: ResourceType.Kmip
    });

    const bumped = await this.transactionRunner.run(async ({ stores, tx }) => {
      await this.resourceAuthMethodService.within(tx).consumeEnrollmentToken(enrollmentTokenId);
      const kmipServer = await stores.kmipServerStore.bumpTokenVersion(resource.id);
      if (!kmipServer) throw new EntityNotFoundError({ message: `KMIP server ${resource.id} not found` });
      return kmipServer;
    });
    return { ...this.signIn(bumped), enrollmentTokenId };
  }

  // Does not bump tokenVersion: a running server keeps working until it logs in with the new token.
  async mintEnrollmentToken({ actor, kmipServerId }: { actor: TActorContext; kmipServerId: string }) {
    await this.assertPermission(actor, OrgPermissionKmipServerActions.EditKmipServers);
    const kmipServer = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId: actor.org.id });

    const { id, token, expiresAt } = await this.resourceTokenService.mintEnrollmentToken({
      resource: resourceOf(kmipServerId),
      orgId: actor.org.id
    });
    return { id, token, expiresAt, kmipServerName: kmipServer.name };
  }

  async revokeAccess({ actor, kmipServerId }: { actor: TActorContext; kmipServerId: string }) {
    await this.assertPermission(actor, OrgPermissionKmipServerActions.RevokeKmipServerAccess);
    const kmipServer = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId: actor.org.id });

    const resource = resourceOf(kmipServerId);
    const method = await this.resourceAuthMethodService.findMethod(resource);
    if (!method) throw new EntityNotFoundError({ message: "KMIP server has no auth method configured" });

    await this.transactionRunner.run(async ({ stores, tx }) => {
      await this.resourceAuthMethodService.within(tx).dropPendingTokens(resource);
      await stores.kmipServerStore.bumpTokenVersion(kmipServerId);
    });
    return { kmipServerName: kmipServer.name, method: method as `${TSettableAuthMethod}` };
  }

  // Does not bump tokenVersion: a running server keeps its access token until it next logs in.
  async setAuthMethod({
    actor,
    kmipServerId,
    authMethod
  }: {
    actor: TActorContext;
    kmipServerId: string;
    authMethod: TSetKmipServerAuthMethod;
  }): Promise<TKmipServerWithAuthMethod> {
    const kmipServer = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId: actor.org.id });
    await this.assertPermission(actor, OrgPermissionKmipServerActions.EditKmipServers);

    const view = await this.resourceAuthMethodService.setMethod({
      resource: resourceOf(kmipServerId),
      orgId: actor.org.id,
      legacyIdentityId: null,
      authMethod
    });
    return { kmipServer: kmipServer.toJSON(), authMethod: view };
  }

  async canRevoke({ id, tokenVersion }: { id: string; tokenVersion: number }) {
    return this.resourceAuthMethodService.canRevoke({ resource: resourceOf(id), tokenVersion, legacyIdentityId: null });
  }

  private async assertPermission(actor: TActorContext, action: OrgPermissionKmipServerActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action, subject: OrgPermissionSubjects.KmipServer });
  }

  private signIn({ id, name, orgId, tokenVersion }: { id: string; name: string; orgId: string; tokenVersion: number }) {
    return {
      accessToken: this.resourceTokenService.issueAccessToken({ resource: resourceOf(id), orgId, tokenVersion }),
      kmipServerId: id,
      kmipServerName: name,
      orgId
    };
  }
}
