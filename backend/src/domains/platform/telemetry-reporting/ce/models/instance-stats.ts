import type { TTelemetryInstanceStatsEvent } from "@app/domains/platform/telemetry-core/ce/module";

type TInstanceStatsProperties = TTelemetryInstanceStatsEvent["properties"];

// Properties that are neither counted by a domain nor sent as they were counted.
type TDerivedProperty = "organizations" | "organizationNames" | "organizationBreakdown" | "infisicalVersion";

export type TInstanceCounts = Omit<TInstanceStatsProperties, TDerivedProperty>;

export type TInstanceStatsInput = {
  counts: TInstanceCounts;
  organizations: { id: string; name: string }[];
  acceptedUsersByOrg: { orgId: string; users: number }[];
  projectsByOrg: { orgId: string; projects: number }[];
  infisicalVersion?: string;
};

// Everything a self-hosted instance holds, as sent once a day.
export class InstanceStats {
  private constructor(
    private readonly counts: TInstanceCounts,
    private readonly organizations: { id: string; name: string }[],
    private readonly usersByOrg: Map<string, number>,
    private readonly projectsByOrg: Map<string, number>,
    private readonly infisicalVersion: string | undefined
  ) {}

  static create({
    counts,
    organizations,
    acceptedUsersByOrg,
    projectsByOrg,
    infisicalVersion
  }: TInstanceStatsInput): InstanceStats {
    return new InstanceStats(
      counts,
      organizations,
      new Map(acceptedUsersByOrg.map(({ orgId, users }) => [orgId, users])),
      new Map(projectsByOrg.map(({ orgId, projects }) => [orgId, projects])),
      infisicalVersion
    );
  }

  toEventProperties(): TInstanceStatsProperties {
    return {
      ...this.counts,
      organizations: this.organizations.length,
      organizationNames: this.organizations.map(({ name }) => name),
      organizationBreakdown: this.organizations.map(({ id, name }) => ({
        orgId: id,
        name,
        users: this.usersByOrg.get(id) ?? 0,
        projects: this.projectsByOrg.get(id) ?? 0
      })),
      ...(this.infisicalVersion ? { infisicalVersion: this.infisicalVersion } : {})
    };
  }
}
