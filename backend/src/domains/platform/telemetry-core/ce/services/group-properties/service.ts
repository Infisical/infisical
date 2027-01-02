import type { InstanceEntitlements, TLicenseService } from "@app/domains/platform/license/ce/module";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { DeploymentType } from "../../models/deployment-type";
import type {
  TEmailDomainService,
  TOrgGroupProperties,
  TProductAnalyticsClient,
  TProductAnalyticsClientFactory,
  TTelemetryDedupCache
} from "../dependencies";

const BATCH_SIZE = 1000;

export type TOrgGroupRefresh = { organizationId: string; organizationName?: string; distinctId: string };

export type TGroupPropertiesService = {
  // Sends the org's name, plan, seats and domain, at most once an hour per org. Logs a failure instead of throwing.
  refreshHourly(client: TProductAnalyticsClient, refresh: TOrgGroupRefresh): Promise<void>;
  // Sends in the background, so a batch PostHog refuses may only be logged.
  setForOrgs(orgs: TOrgGroupProperties[]): Promise<void>;
  // Rejects when PostHog refuses a batch; the batches before it were accepted.
  setForOrgsOrThrow(orgs: TOrgGroupProperties[]): Promise<void>;
};

const inBatches = (orgs: TOrgGroupProperties[]) =>
  Array.from({ length: Math.ceil(orgs.length / BATCH_SIZE) }, (_, i) =>
    orgs.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE)
  );

const sendInBatches = async (client: TProductAnalyticsClient, orgs: TOrgGroupProperties[]) => {
  for (const batch of inBatches(orgs)) {
    batch.forEach((org) => client.setGroupProperties(org));
    // eslint-disable-next-line no-await-in-loop
    await client.flush();
  }
};

export class GroupPropertiesService implements TGroupPropertiesService {
  constructor(
    private readonly sharedClient: TProductAnalyticsClient | null,
    private readonly clientFactory: TProductAnalyticsClientFactory,
    private readonly dedupCache: TTelemetryDedupCache,
    private readonly licenseService: TLicenseService,
    private readonly organizationsService: TOrganizationsService,
    private readonly emailDomainService: TEmailDomainService,
    private readonly config: { isDedicated: boolean; region?: string }
  ) {}

  async refreshHourly(
    client: TProductAnalyticsClient,
    { organizationId, organizationName, distinctId }: TOrgGroupRefresh
  ): Promise<void> {
    try {
      if (!(await this.dedupCache.claimGroupRefresh(organizationId))) return;
      const properties = await this.describeOrg(organizationId, organizationName);
      client.setGroupProperties({ organizationId, properties, distinctId });
    } catch (error) {
      logger.error(error, `Failed to refresh PostHog group properties [orgId=${organizationId}]`);
    }
  }

  async setForOrgs(orgs: TOrgGroupProperties[]): Promise<void> {
    if (this.sharedClient) await sendInBatches(this.sharedClient, orgs);
  }

  async setForOrgsOrThrow(orgs: TOrgGroupProperties[]): Promise<void> {
    if (!this.sharedClient) return;
    // The shared client sends by itself once messages queue up and only logs a batch PostHog refuses there, so these
    // go through a client that sends nothing until flush().
    await sendInBatches(this.clientFactory.createForGroupBatches(BATCH_SIZE), orgs);
  }

  // Each lookup that fails leaves its properties out, so PostHog keeps their last values.
  private async describeOrg(orgId: string, orgName?: string): Promise<Record<string, unknown>> {
    const { properties: orgProperties, isMissing } = await this.describeIdentity(orgId, orgName);
    return {
      ...this.describeInstance(this.licenseService.getInstanceEntitlements()),
      ...orgProperties,
      ...(await this.describePlan(orgId)),
      ...(isMissing ? {} : await this.describeDomain(orgId))
    };
  }

  private describeInstance(entitlements: InstanceEntitlements): Record<string, unknown> {
    const { isDedicated, region } = this.config;
    const isCloudInstance = entitlements.isCloud();
    return {
      is_cloud: isCloudInstance,
      instance_type: entitlements.instanceType,
      deployment_type: DeploymentType.resolve({ isCloudInstance, isDedicated, region }).name,
      ...(region ? { region } : {})
    };
  }

  private async describeIdentity(orgId: string, orgName?: string) {
    const named = orgName ? { name: orgName } : {};
    try {
      const organization = await this.organizationsService.findRootOrganization(orgId);
      // Null for a sub-org too.
      if (!organization) return { properties: named, isMissing: true };
      const { name, createdAt } = organization.toJSON();
      return { properties: { name, created_at: createdAt.toISOString(), ...named }, isMissing: false };
    } catch (error) {
      logger.error(error, `Failed to read the org for PostHog group properties [orgId=${orgId}]`);
      return { properties: named, isMissing: false };
    }
  }

  private async describePlan(orgId: string): Promise<Record<string, unknown>> {
    try {
      const [plan, seatUsage] = await Promise.all([
        this.licenseService.getPlan(orgId),
        this.licenseService.getSeatUsage(orgId)
      ]);
      return {
        plan: plan.slug ?? "free",
        seat_count: seatUsage.membersUsed,
        has_secret_scanning: plan.has(PlanFeature.SecretScanning)
      };
    } catch (error) {
      logger.error(error, `Failed to read the org's plan for PostHog group properties [orgId=${orgId}]`);
      return {};
    }
  }

  // Skipped for a sub-org, whose lookup would return its root's domains.
  private async describeDomain(orgId: string): Promise<Record<string, unknown>> {
    try {
      const [domain] = await this.emailDomainService.listVerifiedDomains(orgId);
      return domain ? { domain } : {};
    } catch (error) {
      logger.error(error, `Failed to read the org's domain for PostHog group properties [orgId=${orgId}]`);
      return {};
    }
  }
}
