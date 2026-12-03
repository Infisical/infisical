import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  OrgPermissionGatewayActions,
  OrgPermissionRelayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  KubernetesTokenReviewMode,
  RESOURCE_LABEL,
  ResourceAuthMethodType,
  ResourceType,
  TAuthMethodView,
  TResourceAuthMethodService,
  TResourceLoginService,
  TResourceTokenService,
  TSetAuthMethodInput
} from "@app/domains/platform/resource-auth/ce/module";

import { TGatewayAttachService } from "../../../ce/services/dependencies";
import { TGatewayStore, TGatewayStores, TKubernetesGatewayReview, TRelayStore } from "../dependencies";

export type TLoginResourceType = ResourceType.Gateway | ResourceType.Relay;

export type TLoginResourceRef = { type: TLoginResourceType; id: string };

type TPermissionIntent = "list" | "edit" | "create" | "issue" | "revoke";

const GATEWAY_PERMISSION: Record<TPermissionIntent, OrgPermissionGatewayActions> = {
  list: OrgPermissionGatewayActions.ListGateways,
  edit: OrgPermissionGatewayActions.EditGateways,
  create: OrgPermissionGatewayActions.EditGateways,
  issue: OrgPermissionGatewayActions.EditGateways,
  revoke: OrgPermissionGatewayActions.RevokeGatewayAccess
};

const RELAY_PERMISSION: Record<TPermissionIntent, OrgPermissionRelayActions> = {
  list: OrgPermissionRelayActions.ListRelays,
  edit: OrgPermissionRelayActions.EditRelays,
  create: OrgPermissionRelayActions.EditRelays,
  issue: OrgPermissionRelayActions.EditRelays,
  revoke: OrgPermissionRelayActions.RevokeRelayAccess
};

type TOwnerStores = Pick<TGatewayStores, "gatewayStore" | "relayStore">;

type TOwner = { id: string; name: string; orgId: string | null; identityId: string | null; tokenVersion: number };

// Bumps tokenVersion and clears the heartbeats. Null when the resource is gone.
const bumpTokenVersion = (resource: TLoginResourceRef, stores: TOwnerStores): Promise<number | null> =>
  resource.type === ResourceType.Gateway
    ? stores.gatewayStore.bumpTokenVersion(resource.id)
    : stores.relayStore.bumpTokenVersion(resource.id);

// What the routers record on the login audit log and send back to the agent.
export type TResourceLoginResult = {
  accessToken: string;
  resourceId: string;
  resourceName: string;
  orgId: string;
};

export type TGatewayLoginService = {
  // A refused credential throws Resource Auth's AuthenticationRefusedError; its details carry the reason code, the
  // resource and the org for the login-failed audit log.
  loginWithAws(input: {
    resource: TLoginResourceRef;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<TResourceLoginResult & { configId: string; principalArn: string; accountId: string }>;
  loginWithGcp(input: {
    resource: TLoginResourceRef;
    jwt: string;
  }): Promise<
    TResourceLoginResult & { configId: string; serviceAccountEmail: string; projectId?: string; zone?: string }
  >;
  loginWithKubernetes(input: {
    resource: TLoginResourceRef;
    jwt: string;
  }): Promise<TResourceLoginResult & { configId: string; namespace: string; serviceAccountName: string }>;
  loginWithToken(input: {
    token: string;
    expectedResourceType: TLoginResourceType;
  }): Promise<TResourceLoginResult & { resourceType: TLoginResourceType; enrollmentTokenId: string }>;
  // intent "create" is minting right after create; both are the Edit permission today.
  mintEnrollmentToken(input: {
    resource: TLoginResourceRef;
    actor: TActorContext;
    intent?: "create" | "issue";
  }): Promise<{
    id: string;
    token: string;
    expiresAt: Date;
    ttl: number;
    createdAt: Date;
    resourceName: string;
    orgId: string;
  }>;
  revokeAccess(input: {
    resource: TLoginResourceRef;
    actor: TActorContext;
  }): Promise<{ resourceId: string; resourceName: string; orgId: string; method: ResourceAuthMethodType }>;
  setAuthMethod(input: {
    resource: TLoginResourceRef;
    authMethod: TSetAuthMethodInput;
    actor: TActorContext;
  }): Promise<{ resourceId: string; resourceName: string; authMethod: TAuthMethodView }>;
  getAuthMethodView(input: { resource: TLoginResourceRef; actor: TActorContext }): Promise<TAuthMethodView>;
  // No permission check: the caller already loaded the resource for the actor.
  canRevoke(input: { resource: TLoginResourceRef; tokenVersion: number; identityId: string | null }): Promise<boolean>;
};

// The owner side of Resource Auth for gateways and relays: authorizes the caller, loads its own row, asks Resource Auth
// to verify the credential, bumps its own tokenVersion and asks Resource Auth to sign.
export class GatewayLoginService implements TGatewayLoginService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TGatewayStores>,
    private readonly gatewayStore: TGatewayStore,
    private readonly relayStore: TRelayStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly resourceAuthMethodService: TResourceAuthMethodService,
    private readonly resourceLoginService: TResourceLoginService,
    private readonly resourceTokenService: TResourceTokenService,
    private readonly gatewayAttachService: Pick<
      TGatewayAttachService,
      "assertKubernetesProxyAttachable" | "buildKubernetesProxyResolver"
    >,
    private readonly kubernetesGatewayReview: Pick<TKubernetesGatewayReview, "assertNoProxyCycle">
  ) {}

  async loginWithAws({
    resource,
    iamHttpRequestMethod,
    iamRequestBody,
    iamRequestHeaders
  }: {
    resource: TLoginResourceRef;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }) {
    const { owner, orgId } = await this.loadForLogin(resource);
    const verified = await this.resourceLoginService.verifyAws({
      resource,
      orgId,
      resourceName: owner.name,
      iamHttpRequestMethod,
      iamRequestBody,
      iamRequestHeaders
    });
    return { ...(await this.issue(resource, owner, orgId)), ...verified };
  }

  async loginWithGcp({ resource, jwt }: { resource: TLoginResourceRef; jwt: string }) {
    const { owner, orgId } = await this.loadForLogin(resource);
    const verified = await this.resourceLoginService.verifyGcp({ resource, orgId, resourceName: owner.name, jwt });
    return { ...(await this.issue(resource, owner, orgId)), ...verified };
  }

  async loginWithKubernetes({ resource, jwt }: { resource: TLoginResourceRef; jwt: string }) {
    const { owner, orgId } = await this.loadForLogin(resource);
    const verified = await this.resourceLoginService.verifyKubernetes({
      resource,
      orgId,
      resourceName: owner.name,
      jwt,
      proxyResolver: this.gatewayAttachService.buildKubernetesProxyResolver()
    });
    return { ...(await this.issue(resource, owner, orgId)), ...verified };
  }

  // The token is consumed in the same transaction as the version bump, so a token can never be spent without the
  // bump that invalidates the access token it replaces.
  async loginWithToken({ token, expectedResourceType }: { token: string; expectedResourceType: TLoginResourceType }) {
    const { resource, enrollmentTokenId } = await this.resourceLoginService.verifyEnrollmentToken({
      token,
      expectedResourceType
    });
    const linked: TLoginResourceRef = { type: expectedResourceType, id: resource.id };

    const result = await this.transactionRunner.run(async ({ stores, tx }) => {
      await this.resourceAuthMethodService.within(tx).consumeEnrollmentToken(enrollmentTokenId);
      const owner = await this.loadOwner(linked, stores);
      const tokenVersion = owner ? await bumpTokenVersion(linked, stores) : null;
      if (!owner || tokenVersion === null) {
        throw new EntityNotFoundError({ message: `${RESOURCE_LABEL[linked.type]} ${linked.id} not found` });
      }
      return { name: owner.name, orgId: owner.orgId, tokenVersion };
    });

    if (!result.orgId) {
      throw new RuleViolationError({ message: "Enrollment token is not linked to a resource" });
    }

    return {
      accessToken: this.resourceTokenService.issueAccessToken({
        resource: linked,
        orgId: result.orgId,
        tokenVersion: result.tokenVersion
      }),
      resourceType: linked.type,
      resourceId: linked.id,
      resourceName: result.name,
      orgId: result.orgId,
      enrollmentTokenId
    };
  }

  // Does not bump tokenVersion: a running resource keeps working until it logs in with the new token.
  async mintEnrollmentToken({
    resource,
    actor,
    intent = "issue"
  }: {
    resource: TLoginResourceRef;
    actor: TActorContext;
    intent?: "create" | "issue";
  }) {
    await this.assertPermission(actor, intent, resource.type);
    const owner = await this.loadInActorOrg(resource, actor);

    const minted = await this.resourceTokenService.mintEnrollmentToken({ resource, orgId: actor.org.id });
    return { ...minted, resourceName: owner.name, orgId: actor.org.id };
  }

  async revokeAccess({ resource, actor }: { resource: TLoginResourceRef; actor: TActorContext }) {
    await this.assertPermission(actor, "revoke", resource.type);
    const owner = await this.loadInActorOrg(resource, actor);
    const label = RESOURCE_LABEL[resource.type];

    // Read without the legacy identity, which would answer with an identity view: an identity-bound resource with no
    // binding is "not configured", before the identity refusal.
    const view = await this.resourceAuthMethodService.getView({
      resource,
      orgId: actor.org.id,
      legacyIdentityId: null
    });
    if (!view) {
      throw new EntityNotFoundError({ message: `${label} has no auth method configured` });
    }
    if (owner.identityId) {
      throw new RuleViolationError({
        message: `Identity-bound ${label.toLowerCase()}s cannot be revoked directly. Create a new ${label.toLowerCase()} with AWS, GCP, Kubernetes, or Token auth instead.`
      });
    }

    await this.transactionRunner.run(async ({ stores, tx }) => {
      await this.resourceAuthMethodService.within(tx).dropPendingTokens(resource);
      const tokenVersion = await bumpTokenVersion(resource, stores);
      if (tokenVersion === null) {
        throw new EntityNotFoundError({ message: `${label} ${resource.id} not found` });
      }
      // Routing only checks that a transport is recorded, so a running agent would keep receiving traffic until it
      // next authenticates. Clearing them cuts it off now.
      if (resource.type === ResourceType.Gateway) {
        await stores.gatewayStore.clearTransports(resource.id);
      }
    });

    return { resourceId: resource.id, resourceName: owner.name, orgId: actor.org.id, method: view.method };
  }

  // Does not bump tokenVersion: running resources keep their access token until they next log in.
  async setAuthMethod({
    resource,
    authMethod,
    actor
  }: {
    resource: TLoginResourceRef;
    authMethod: TSetAuthMethodInput;
    actor: TActorContext;
  }) {
    await this.assertPermission(actor, "edit", resource.type);
    const owner = await this.loadInActorOrg(resource, actor);
    const label = RESOURCE_LABEL[resource.type].toLowerCase();

    if (owner.identityId) {
      throw new RuleViolationError({
        message: `This ${label} is using legacy machine identity auth. Create a new ${label} with the desired auth method instead of migrating this one.`
      });
    }

    if (authMethod.method === ResourceAuthMethodType.Kubernetes) {
      const proxy = { gatewayV2Id: authMethod.gatewayV2Id, gatewayPoolId: authMethod.gatewayPoolId };
      if (resource.type === ResourceType.Gateway) {
        await this.kubernetesGatewayReview.assertNoProxyCycle({ resourceGatewayId: resource.id, proxy });
      }

      // A reviewer gateway was only allowed through the gateway review exemption, so it is not carried into another
      // review mode as a kept attachment.
      const previous = await this.resourceAuthMethodService.getView({
        resource,
        orgId: actor.org.id,
        legacyIdentityId: null
      });
      const previousGatewayV2Id =
        previous?.method === ResourceAuthMethodType.Kubernetes &&
        previous.config.tokenReviewMode !== KubernetesTokenReviewMode.Gateway
          ? previous.config.gatewayId
          : undefined;

      await this.gatewayAttachService.assertKubernetesProxyAttachable({
        actor,
        proxy: { ...proxy, tokenReviewMode: authMethod.tokenReviewMode },
        previousGatewayV2Id
      });
    }

    const view = await this.resourceAuthMethodService.setMethod({
      resource,
      orgId: actor.org.id,
      legacyIdentityId: owner.identityId,
      authMethod,
      proxyResolver: this.gatewayAttachService.buildKubernetesProxyResolver()
    });
    return { resourceId: resource.id, resourceName: owner.name, authMethod: view };
  }

  async getAuthMethodView({ resource, actor }: { resource: TLoginResourceRef; actor: TActorContext }) {
    await this.assertPermission(actor, "list", resource.type);
    const owner = await this.loadInActorOrg(resource, actor);

    const view = await this.resourceAuthMethodService.getView({
      resource,
      orgId: actor.org.id,
      legacyIdentityId: owner.identityId
    });
    if (!view) {
      throw new EntityNotFoundError({ message: `${RESOURCE_LABEL[resource.type]} has no auth method configured` });
    }
    return view;
  }

  async canRevoke({
    resource,
    tokenVersion,
    identityId
  }: {
    resource: TLoginResourceRef;
    tokenVersion: number;
    identityId: string | null;
  }) {
    return this.resourceAuthMethodService.canRevoke({ resource, tokenVersion, legacyIdentityId: identityId });
  }

  private async assertPermission(actor: TActorContext, intent: TPermissionIntent, type: TLoginResourceType) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    if (type === ResourceType.Gateway) {
      permission.assert({ action: GATEWAY_PERMISSION[intent], subject: OrgPermissionSubjects.Gateway });
    } else {
      permission.assert({ action: RELAY_PERMISSION[intent], subject: OrgPermissionSubjects.Relay });
    }
  }

  // Outside a transaction these read the replica, as legacy did.
  private get replicaStores(): TOwnerStores {
    return { gatewayStore: this.gatewayStore, relayStore: this.relayStore };
  }

  private async loadOwner(
    resource: TLoginResourceRef,
    stores: TOwnerStores = this.replicaStores
  ): Promise<TOwner | null> {
    const owner =
      resource.type === ResourceType.Gateway
        ? await stores.gatewayStore.findById(resource.id)
        : await stores.relayStore.findById(resource.id);
    if (!owner) return null;
    return {
      id: owner.id,
      name: owner.name,
      orgId: owner.orgId,
      identityId: owner.identityId,
      tokenVersion: owner.tokenVersion
    };
  }

  private async loadInActorOrg(resource: TLoginResourceRef, actor: TActorContext): Promise<TOwner> {
    const owner = await this.loadOwner(resource);
    if (!owner || owner.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `${RESOURCE_LABEL[resource.type]} ${resource.id} not found` });
    }
    return owner;
  }

  private async loadForLogin(resource: TLoginResourceRef): Promise<{ owner: TOwner; orgId: string }> {
    const owner = await this.loadOwner(resource);
    if (!owner || !owner.orgId) {
      throw new AuthenticationRefusedError({
        message: `Invalid ${RESOURCE_LABEL[resource.type].toLowerCase()} credentials`
      });
    }
    return { owner, orgId: owner.orgId };
  }

  // A resource deleted between the credential check and the bump is answered like an unknown one.
  private async issue(resource: TLoginResourceRef, owner: TOwner, orgId: string): Promise<TResourceLoginResult> {
    const tokenVersion = await bumpTokenVersion(resource, this.replicaStores);
    if (tokenVersion === null) {
      throw new AuthenticationRefusedError({
        message: `Invalid ${RESOURCE_LABEL[resource.type].toLowerCase()} credentials`
      });
    }
    return {
      accessToken: this.resourceTokenService.issueAccessToken({ resource, orgId, tokenVersion }),
      resourceId: resource.id,
      resourceName: owner.name,
      orgId
    };
  }
}
