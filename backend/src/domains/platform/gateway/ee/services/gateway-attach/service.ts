import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { KubernetesTokenReviewMode, TKubernetesProxyResolver } from "@app/domains/platform/resource-auth/ce/module";

import { TGatewayAttachService } from "../../../ce/services/dependencies";
import { TGatewayPoolStore, TGatewayStore, TKubernetesGatewayReview } from "../dependencies";
import { assertGatewayPoolsOnPlan } from "../helpers/assert-gateway-pools-on-plan";

export class GatewayAttachService implements TGatewayAttachService {
  constructor(
    private readonly gatewayStore: Pick<TGatewayStore, "findInOrg">,
    private readonly gatewayPoolStore: Pick<TGatewayPoolStore, "findInOrg">,
    private readonly orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">,
    private readonly licenseService: Pick<TLicenseService, "getPlan">,
    private readonly organizationsService: Pick<TOrganizationsService, "findOrganizationSettings">,
    private readonly kubernetesGatewayReview: Pick<TKubernetesGatewayReview, "buildProxyResolver">
  ) {}

  // Does not require a healthy member: a pool may be attached before its gateways connect.
  async resolveAttachableGatewayFromPool({
    poolId,
    orgId,
    actor
  }: {
    poolId: string;
    orgId: string;
    actor: TActorContext;
  }): Promise<void> {
    await assertGatewayPoolsOnPlan(this.licenseService, orgId);

    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({
      action: OrgPermissionGatewayPoolActions.AttachGatewayPools,
      subject: OrgPermissionSubjects.GatewayPool
    });

    const pool = await this.gatewayPoolStore.findInOrg({ id: poolId, orgId });
    if (!pool) {
      throw new EntityNotFoundError({ message: `Gateway pool with ID ${poolId} not found` });
    }
  }

  async assertGatewayBindingInOrg({
    gatewayId,
    gatewayPoolId,
    orgId
  }: {
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
    orgId: string;
  }): Promise<void> {
    if (gatewayId) {
      const gateway = await this.gatewayStore.findInOrg({ id: gatewayId, orgId });
      if (!gateway) {
        throw new EntityNotFoundError({ message: `Gateway with ID '${gatewayId}' not found` });
      }
    }
    if (gatewayPoolId) {
      const pool = await this.gatewayPoolStore.findInOrg({ id: gatewayPoolId, orgId });
      if (!pool) {
        throw new EntityNotFoundError({ message: `Gateway pool with ID '${gatewayPoolId}' not found` });
      }
    }
  }

  // Only a newly attached individual gateway is refused. Keeping the one a resource already has stays allowed, since
  // clients re-send unchanged values on every save and resources created before the policy was enabled must stay
  // editable.
  async assertIndividualGatewayAllowed({
    orgId,
    gatewayId,
    previousGatewayId,
    inheritedFrom
  }: {
    orgId: string;
    gatewayId?: string | null;
    previousGatewayId?: string | null;
    // Names what the gateway was copied from (such as a template), so the error points at what to fix.
    inheritedFrom?: string;
  }): Promise<void> {
    if (!gatewayId || gatewayId === previousGatewayId) return;

    const settings = await this.organizationsService.findOrganizationSettings(orgId);
    if (settings?.requireGatewayPools && inheritedFrom) {
      throw new RuleViolationError({
        message: `${inheritedFrom} uses an individual gateway, but your organization requires resources to connect through a gateway pool. Update it to use a gateway pool, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.`
      });
    }
    if (settings?.requireGatewayPools) {
      throw new RuleViolationError({
        message:
          "Your organization requires resources to connect through a gateway pool. Select a gateway pool instead of an individual gateway, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking."
      });
    }
  }

  async assertKubernetesProxyAttachable({
    actor,
    proxy,
    previousGatewayV2Id
  }: {
    actor: TActorContext;
    proxy: { gatewayV2Id?: string | null; gatewayPoolId?: string | null; tokenReviewMode?: string | null };
    previousGatewayV2Id?: string | null;
  }): Promise<void> {
    if (!proxy.gatewayV2Id && !proxy.gatewayPoolId) return;

    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    if (proxy.gatewayV2Id) {
      permission.assert({ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway });
      // The reviewing gateway attests every login, so it has to be one specific gateway and a pool is refused for this
      // mode. Exempting it keeps the mode usable under the org's pool requirement.
      if (proxy.tokenReviewMode !== KubernetesTokenReviewMode.Gateway) {
        await this.assertIndividualGatewayAllowed({
          orgId: actor.org.id,
          gatewayId: proxy.gatewayV2Id,
          previousGatewayId: previousGatewayV2Id
        });
      }
    }

    // Pools carry their own attach permission, so holding it for gateways is not sufficient.
    if (proxy.gatewayPoolId) {
      permission.assert({
        action: OrgPermissionGatewayPoolActions.AttachGatewayPools,
        subject: OrgPermissionSubjects.GatewayPool
      });
      await assertGatewayPoolsOnPlan(this.licenseService, actor.org.id);
    }
  }

  buildKubernetesProxyResolver(): TKubernetesProxyResolver {
    return this.kubernetesGatewayReview.buildProxyResolver();
  }
}
