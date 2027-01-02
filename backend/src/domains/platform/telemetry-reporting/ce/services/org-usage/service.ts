import type { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import type { TGroupPropertiesService, TOrgGroupProperties } from "@app/domains/platform/telemetry-core/ce/module";
import { logger } from "@app/lib/logger";

import { GatewayOrgUsage } from "../../models/gateway-org-usage";
import { PamOrgUsage } from "../../models/pam-org-usage";
import { PkiOrgUsage } from "../../models/pki-org-usage";
import type { TGatewayOrgUsageReader, TPamOrgUsageService, TReportedOrgsCache, TReportedUsage } from "../dependencies";

// Writes each root org's usage of a product to its PostHog group.
export type TOrgUsageService = {
  reportPki(): Promise<void>;
  reportPam(): Promise<void>;
  reportGateways(): Promise<void>;
};

export class OrgUsageService implements TOrgUsageService {
  constructor(
    private readonly certManagerService: TCertManagerService,
    private readonly pamOrgUsageService: TPamOrgUsageService,
    private readonly gatewayReadService: TGatewayOrgUsageReader,
    private readonly groupPropertiesService: TGroupPropertiesService,
    private readonly reportedOrgsCache: TReportedOrgsCache
  ) {}

  async reportPki(): Promise<void> {
    const usage = await this.certManagerService.getPkiUsageByRootOrg();
    const countedAt = new Date();
    await this.groupPropertiesService.setForOrgs(
      usage.map(({ rootOrgId, ...counts }) => ({
        organizationId: rootOrgId,
        properties: PkiOrgUsage.from(counts).toGroupProperties(countedAt)
      }))
    );
    logger.info(`telemetry: updated PKI org usage [orgCount=${usage.length}]`);
  }

  async reportPam(): Promise<void> {
    const usage = await this.pamOrgUsageService.getUsageByRootOrg();
    const countedAt = new Date();
    await this.reportAndZeroDropped(
      "pam",
      usage.map(({ rootOrgId, ...counts }) => ({
        organizationId: rootOrgId,
        properties: PamOrgUsage.from(counts).toGroupProperties(countedAt)
      })),
      PamOrgUsage.from(this.pamOrgUsageService.getEmptyUsage()).toGroupProperties(countedAt)
    );
  }

  async reportGateways(): Promise<void> {
    const usage = await this.gatewayReadService.getUsageByRootOrg();
    const countedAt = new Date();
    await this.reportAndZeroDropped(
      "gateway",
      usage.map(({ rootOrgId, ...counts }) => ({
        organizationId: rootOrgId,
        properties: GatewayOrgUsage.from(counts).toGroupProperties(countedAt)
      })),
      GatewayOrgUsage.none().toGroupProperties(countedAt)
    );
  }

  // PostHog keeps a group's properties until they are overwritten, so an org reported last run that is missing now
  // gets zeros. Every org about to be sent is saved first, since PostHog can accept one batch and refuse a later one,
  // and an org leaves the list only once a run that sent its zeros succeeds.
  private async reportAndZeroDropped(
    usage: TReportedUsage,
    orgs: TOrgGroupProperties[],
    zeroProperties: Record<string, unknown>
  ): Promise<void> {
    const reportedOrgIds = new Set(orgs.map(({ organizationId }) => organizationId));
    const previousOrgIds = await this.reportedOrgsCache.list(usage);
    const droppedOrgIds = previousOrgIds.filter((orgId) => !reportedOrgIds.has(orgId));

    await this.reportedOrgsCache.save(usage, [...new Set([...previousOrgIds, ...reportedOrgIds])]);
    await this.groupPropertiesService.setForOrgsOrThrow([
      ...orgs,
      ...droppedOrgIds.map((organizationId) => ({ organizationId, properties: zeroProperties }))
    ]);
    await this.reportedOrgsCache.save(usage, [...reportedOrgIds]);

    logger.info(
      `telemetry: updated ${usage} org usage [orgCount=${reportedOrgIds.size}] [droppedOrgCount=${droppedOrgIds.length}]`
    );
  }
}
