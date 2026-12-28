import { RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { AuthTokenType } from "@app/lib/auth/actor-types";

import { ResourceAuthMethodType } from "../../../ce/models/auth-method";
import { RESOURCE_LABEL, ResourceType, TResourceRef } from "../../../ce/models/resource-ref";
import { TResourceTokenService } from "../../../ce/services/dependencies";
import { EnrollmentToken } from "../../models/enrollment-token";
import { TAccessTokenSigner, TResourceAuthStores } from "../dependencies";

// The payloads are what the auth plugin reads back; they must stay identical to tokens already issued.
const ACCESS_TOKEN_PAYLOAD: Record<
  ResourceType,
  (input: { id: string; orgId: string; tokenVersion: number }) => Record<string, unknown>
> = {
  [ResourceType.Gateway]: ({ id, orgId, tokenVersion }) => ({
    gatewayId: id,
    orgId,
    authTokenType: AuthTokenType.GATEWAY_ACCESS_TOKEN,
    tokenVersion
  }),
  [ResourceType.Relay]: ({ id, orgId, tokenVersion }) => ({
    relayId: id,
    orgId,
    authTokenType: AuthTokenType.RELAY_ACCESS_TOKEN,
    tokenVersion
  }),
  [ResourceType.Kmip]: ({ id, orgId, tokenVersion }) => ({
    kmipServerId: id,
    orgId,
    authTokenType: AuthTokenType.KMIP_SERVER_ACCESS_TOKEN,
    tokenVersion
  }),
  [ResourceType.AgentVaultProxy]: ({ id, orgId, tokenVersion }) => ({
    agentVaultProxyId: id,
    orgId,
    authTokenType: AuthTokenType.AGENT_VAULT_PROXY_ACCESS_TOKEN,
    tokenVersion
  })
};

export class ResourceTokenService implements TResourceTokenService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TResourceAuthStores>,
    private readonly accessTokenSigner: TAccessTokenSigner
  ) {}

  async mintEnrollmentToken({
    resource,
    orgId
  }: {
    resource: TResourceRef;
    orgId: string;
  }): Promise<{ id: string; token: string; expiresAt: Date; ttl: number; createdAt: Date }> {
    return this.transactionRunner.run(async ({ stores }) => {
      const binding = await stores.resourceAuthBindingStore.findByResource(resource);
      if (!binding || binding.method !== ResourceAuthMethodType.Token) {
        throw new RuleViolationError({
          message: `${RESOURCE_LABEL[resource.type]} is not configured for token authentication (current method: ${binding?.method ?? "none"})`
        });
      }

      await stores.enrollmentTokenStore.deleteForBinding(binding.id);
      const { token, plainToken } = EnrollmentToken.issue({
        orgId,
        bindingId: binding.id,
        resourceType: resource.type
      });
      await stores.enrollmentTokenStore.insert(token);

      return {
        id: token.id,
        token: plainToken,
        expiresAt: token.expiresAt,
        ttl: token.ttl,
        createdAt: token.createdAt
      };
    });
  }

  // Non-expiring: the owner's tokenVersion check in the auth plugin is the only kill switch.
  issueAccessToken({
    resource,
    orgId,
    tokenVersion
  }: {
    resource: TResourceRef;
    orgId: string;
    tokenVersion: number;
  }): string {
    return this.accessTokenSigner.sign(ACCESS_TOKEN_PAYLOAD[resource.type]({ id: resource.id, orgId, tokenVersion }));
  }
}
