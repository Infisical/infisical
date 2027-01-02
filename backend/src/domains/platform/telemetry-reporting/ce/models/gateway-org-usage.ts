export type TGatewayUsageCounts = {
  gateways: number;
  reachableGateways: number;
  directOnlyGateways: number;
  relayOnlyGateways: number;
  directAndRelayGateways: number;
  gatewaysWithUnreportedCliVersion: number;
  gatewaysWithUnknownCliVersion: number;
  oldestCliVersion: string | null;
  newestCliVersion: string | null;
};

export class GatewayOrgUsage {
  private constructor(private readonly counts: TGatewayUsageCounts) {}

  static from(counts: TGatewayUsageCounts): GatewayOrgUsage {
    return new GatewayOrgUsage(counts);
  }

  static none(): GatewayOrgUsage {
    return new GatewayOrgUsage({
      gateways: 0,
      reachableGateways: 0,
      directOnlyGateways: 0,
      relayOnlyGateways: 0,
      directAndRelayGateways: 0,
      gatewaysWithUnreportedCliVersion: 0,
      gatewaysWithUnknownCliVersion: 0,
      oldestCliVersion: null,
      newestCliVersion: null
    });
  }

  toGroupProperties(countedAt: Date): Record<string, unknown> {
    return {
      gateways: this.counts.gateways,
      gateways_reachable: this.counts.reachableGateways,
      gateways_direct_only: this.counts.directOnlyGateways,
      gateways_relay_only: this.counts.relayOnlyGateways,
      gateways_direct_and_relay: this.counts.directAndRelayGateways,
      gateways_cli_version_unreported: this.counts.gatewaysWithUnreportedCliVersion,
      gateways_cli_version_unknown: this.counts.gatewaysWithUnknownCliVersion,
      gateway_cli_version_oldest: this.counts.oldestCliVersion,
      gateway_cli_version_newest: this.counts.newestCliVersion,
      gateway_usage_counted_at: countedAt.toISOString()
    };
  }
}
