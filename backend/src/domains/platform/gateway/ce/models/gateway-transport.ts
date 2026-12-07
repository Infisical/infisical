export enum GatewayTransport {
  Direct = "direct",
  Relay = "relay"
}

export type TGatewayTransportsRecord = {
  directAddress?: string | null;
  relayId?: string | null;
  directHeartbeat?: Date | null;
  heartbeatTTL?: number | null;
};

// The transports a gateway has configured and how fresh its direct probe is, which decide what a dial may use.
export class GatewayTransports {
  static readonly HEARTBEAT_BUFFER_SECONDS = 30;

  // For old gateways that don't report their interval.
  static readonly DEFAULT_HEARTBEAT_TTL = 1800;

  private constructor(
    private readonly directAddress: string | null,
    private readonly relayId: string | null,
    private readonly directHeartbeat: Date | null,
    private readonly heartbeatTTL: number | null
  ) {}

  static restore({
    directAddress = null,
    relayId = null,
    directHeartbeat = null,
    heartbeatTTL = null
  }: TGatewayTransportsRecord): GatewayTransports {
    return new GatewayTransports(directAddress, relayId, directHeartbeat, heartbeatTTL);
  }

  // The transports a registration or connection hands back, for its audit metadata.
  static listOffered({ directAddress, relayHost }: { directAddress?: string; relayHost?: string }): GatewayTransport[] {
    const transports: GatewayTransport[] = [];
    if (directAddress) transports.push(GatewayTransport.Direct);
    if (relayHost) transports.push(GatewayTransport.Relay);
    return transports;
  }

  // Never probed counts as usable, so a freshly registered gateway is not locked out.
  isDirectProbeHealthy(): boolean {
    if (this.heartbeatTTL === 0) return false;
    if (!this.directHeartbeat) return true;
    const staleAfterMs = ((this.heartbeatTTL ?? 0) + GatewayTransports.HEARTBEAT_BUFFER_SECONDS) * 1000;
    return Date.now() - new Date(this.directHeartbeat).getTime() <= staleAfterMs;
  }

  resolve(transport?: GatewayTransport) {
    const directUsable =
      Boolean(this.directAddress) &&
      (transport === GatewayTransport.Direct || !this.relayId || this.isDirectProbeHealthy());
    const useDirect = transport !== GatewayTransport.Relay && directUsable;
    // Relay credentials ride along even when direct is chosen, so a dial can retry before the probe goes stale.
    const useRelay = transport !== GatewayTransport.Direct && Boolean(this.relayId);

    return { useDirect, useRelay, hasTransport: useDirect || useRelay };
  }

  resolveForClient(clientSupportsDirect: boolean) {
    // Skip a stale direct address only when the relay can take over; otherwise it is the client's only path.
    const allowDirect = clientSupportsDirect && (!this.relayId || this.isDirectProbeHealthy());

    const useDirect = allowDirect && Boolean(this.directAddress);
    const useRelay = Boolean(this.relayId);

    return {
      allowDirect,
      useDirect,
      useRelay,
      hasTransport: useDirect || useRelay,
      isDirectOnlyForOlderClient: Boolean(this.directAddress) && !this.relayId && !clientSupportsDirect,
      gatewayHasTransport: Boolean(this.directAddress || this.relayId)
    };
  }

  toJSON(): TGatewayTransportsRecord {
    return {
      directAddress: this.directAddress,
      relayId: this.relayId,
      directHeartbeat: this.directHeartbeat,
      heartbeatTTL: this.heartbeatTTL
    };
  }
}
