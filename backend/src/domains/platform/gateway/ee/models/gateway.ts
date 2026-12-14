import { randomUUID } from "node:crypto";

import { TGatewaysV2 } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

import { GatewayTransport, GatewayTransports } from "../../ce/models/gateway-transport";

export type TGatewayRecord = TGatewaysV2;

const HOUR_MS = 60 * 60 * 1000;

// A gateway agent deployed in a customer network. Agents, admins and the health cron write its row column by column,
// so it has no change methods: its store writes the columns and the rules here read them.
export class Gateway {
  // Gateways check in every 180 seconds, and one failed check-in marks a gateway unreachable until the next one, so
  // wait out a second miss before alerting.
  static readonly OFFLINE_ALERT_MIN_SILENCE_SECONDS = 2 * 180 + GatewayTransports.HEARTBEAT_BUFFER_SECONDS;

  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly identityIdValue: string | null,
    private readonly relayIdValue: string | null,
    private readonly nameValue: string,
    private readonly heartbeatValue: Date | null,
    private readonly encryptedPamSessionKeyValue: Buffer | null,
    private readonly healthAlertedAtValue: Date | null,
    private readonly tokenVersionValue: number,
    private readonly heartbeatTTLValue: number | null,
    private readonly capabilitiesValue: unknown,
    private readonly directAddressValue: string | null,
    private readonly directHeartbeatValue: Date | null,
    private readonly cliVersionValue: string | null,
    private readonly cliVersionReportedAtValue: Date | null,
    private readonly reportedStatusValue: unknown,
    private readonly reportedStatusAtValue: Date | null,
    private readonly probeStatusValue: unknown,
    private readonly probeStatusAtValue: Date | null,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  // relayId, directAddress and the CLI version are set only by the legacy identity registration, which writes them
  // with the row.
  static create(
    {
      orgId,
      name,
      identityId = null,
      relayId = null,
      directAddress = null,
      cliVersion = null,
      cliVersionReportedAt = null
    }: {
      orgId: string;
      name: string;
      identityId?: string | null;
      relayId?: string | null;
      directAddress?: string | null;
      cliVersion?: string | null;
      cliVersionReportedAt?: Date | null;
    },
    now: Date = new Date()
  ): Gateway {
    if (!name) throw new RuleViolationError({ message: "Gateway name is required" });
    return new Gateway(
      randomUUID(),
      orgId,
      identityId,
      relayId,
      name,
      null,
      null,
      null,
      0,
      null,
      null,
      directAddress,
      null,
      cliVersion,
      cliVersionReportedAt,
      null,
      null,
      null,
      null,
      now,
      now
    );
  }

  static restore({
    id,
    orgId,
    identityId,
    relayId,
    name,
    heartbeat,
    encryptedPamSessionKey,
    healthAlertedAt,
    tokenVersion,
    heartbeatTTL,
    capabilities,
    directAddress,
    directHeartbeat,
    cliVersion,
    cliVersionReportedAt,
    reportedStatus,
    reportedStatusAt,
    probeStatus,
    probeStatusAt,
    createdAt,
    updatedAt
  }: TGatewayRecord): Gateway {
    return new Gateway(
      id,
      orgId,
      identityId ?? null,
      relayId ?? null,
      name,
      heartbeat ?? null,
      encryptedPamSessionKey ?? null,
      healthAlertedAt ?? null,
      tokenVersion ?? 0,
      heartbeatTTL ?? null,
      capabilities ?? null,
      directAddress ?? null,
      directHeartbeat ?? null,
      cliVersion ?? null,
      cliVersionReportedAt ?? null,
      reportedStatus ?? null,
      reportedStatusAt ?? null,
      probeStatus ?? null,
      probeStatusAt ?? null,
      createdAt,
      updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get identityId(): string | null {
    return this.identityIdValue;
  }

  get relayId(): string | null {
    return this.relayIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get heartbeat(): Date | null {
    return this.heartbeatValue;
  }

  get directHeartbeat(): Date | null {
    return this.directHeartbeatValue;
  }

  get heartbeatTTL(): number | null {
    return this.heartbeatTTLValue;
  }

  get directAddress(): string | null {
    return this.directAddressValue;
  }

  get encryptedPamSessionKey(): Buffer | null {
    return this.encryptedPamSessionKeyValue;
  }

  get tokenVersion(): number {
    return this.tokenVersionValue;
  }

  get capabilities(): unknown {
    return this.capabilitiesValue;
  }

  get cliVersion(): string | null {
    return this.cliVersionValue;
  }

  get cliVersionReportedAt(): Date | null {
    return this.cliVersionReportedAtValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  // The transports to probe: whatever is configured now, fresh or not.
  transports(): GatewayTransport[] {
    const transports: GatewayTransport[] = [];
    if (this.directAddressValue) transports.push(GatewayTransport.Direct);
    if (this.relayIdValue) transports.push(GatewayTransport.Relay);
    return transports;
  }

  // Twin of buildGatewayReachableSql: any configured transport with a fresh probe. A gateway never probed, or whose
  // last probe round failed (heartbeatTTL 0), is not reachable.
  isReachable(now: Date): boolean {
    const ttl = this.heartbeatTTLValue ?? 0;
    if (ttl <= 0) return false;
    const isFresh = (probedAt: Date | null) =>
      probedAt !== null &&
      probedAt.getTime() + (ttl + GatewayTransports.HEARTBEAT_BUFFER_SECONDS) * 1000 > now.getTime();
    return (
      (this.directAddressValue !== null && isFresh(this.directHeartbeatValue)) ||
      (this.relayIdValue !== null && isFresh(this.heartbeatValue))
    );
  }

  // Twin of the claim's due check. A down gateway is due once per outage: the last alert must predate its last
  // successful probe, which only moves forward when the gateway comes back. The hour floor caps a gateway that keeps
  // flapping at one alert an hour.
  isOfflineAlertDue(now: Date): boolean {
    const lastSeen = this.lastSeenAt();
    if (lastSeen === null || this.isReachable(now)) return false;
    if (lastSeen.getTime() >= now.getTime() - Gateway.OFFLINE_ALERT_MIN_SILENCE_SECONDS * 1000) return false;
    const alertedAt = this.healthAlertedAtValue;
    if (alertedAt === null) return true;
    return alertedAt < lastSeen && alertedAt.getTime() < now.getTime() - HOUR_MS;
  }

  // Whether clearing these heartbeats must also clear healthAlertedAt, so the next outage is still alerted. Clearing a
  // heartbeat can move the last-seen time back before the last alert, which would hide the next outage. Re-arm only
  // when a cleared heartbeat is newer than that alert, which proves the gateway recovered since; a restart that clears
  // an older one (a new pod IP mid-outage) keeps the hourly floor.
  rearmsOfflineAlert(transports: { heartbeat?: Date | null; directHeartbeat?: Date | null }): boolean {
    const alertedAt = this.healthAlertedAtValue;
    if (!alertedAt) return false;
    const cleared = [
      transports.heartbeat === null ? this.heartbeatValue : null,
      transports.directHeartbeat === null ? this.directHeartbeatValue : null
    ];
    return cleared.some((probedAt) => probedAt && new Date(probedAt) > new Date(alertedAt));
  }

  // The last successful probe on any transport, null when never probed.
  lastSeenAt(): Date | null {
    const probes = [this.heartbeatValue, this.directHeartbeatValue].filter((probe): probe is Date => probe !== null);
    if (probes.length === 0) return null;
    return new Date(Math.max(...probes.map((probe) => probe.getTime())));
  }

  toJSON(): TGatewayRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      identityId: this.identityIdValue,
      relayId: this.relayIdValue,
      name: this.nameValue,
      heartbeat: this.heartbeatValue,
      encryptedPamSessionKey: this.encryptedPamSessionKeyValue,
      healthAlertedAt: this.healthAlertedAtValue,
      tokenVersion: this.tokenVersionValue,
      heartbeatTTL: this.heartbeatTTLValue,
      capabilities: this.capabilitiesValue,
      directAddress: this.directAddressValue,
      directHeartbeat: this.directHeartbeatValue,
      cliVersion: this.cliVersionValue,
      cliVersionReportedAt: this.cliVersionReportedAtValue,
      reportedStatus: this.reportedStatusValue,
      reportedStatusAt: this.reportedStatusAtValue,
      probeStatus: this.probeStatusValue,
      probeStatusAt: this.probeStatusAtValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
