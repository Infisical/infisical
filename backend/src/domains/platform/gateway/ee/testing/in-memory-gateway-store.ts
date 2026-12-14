import { RuleViolationError } from "@app/domains/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TGatewayWithOrgName } from "../../ce/services/dependencies";
import { Gateway, TGatewayRecord } from "../models/gateway";
import { TGatewayProbeStatus, TGatewayReportedStatus } from "../models/gateway-health";
import {
  TGatewayListItem,
  TGatewayOfflineClaim,
  TGatewayRootOrgUsageCounts,
  TGatewayStore,
  TGatewayTransportWrite
} from "../services/dependencies";

const restoreRow = (row: TGatewayRecord | undefined): Gateway | null => (row ? Gateway.restore(row) : null);

type TGatewayStoreState = {
  rows: Map<string, TGatewayRecord>;
  attached: Set<string>;
};

// Organizations and identities live in other tables in Postgres: seed them with seedOrganization and seedIdentity so
// findWithOrgName (an inner join) and listByOrg (a left join) see their names. attachResource stands in for a row in
// another table whose foreign key keeps the gateway from being deleted.
export class InMemoryGatewayStore implements TGatewayStore {
  private state: TGatewayStoreState = { rows: new Map(), attached: new Set() };

  private readonly organizationNames = new Map<string, string>();

  // Sub-org id -> root org id; an org not listed is a root org.
  private readonly rootOrgIds = new Map<string, string>();

  private readonly identityNames = new Map<string, string>();

  seedOrganization(id: string, name: string, rootOrgId?: string): void {
    this.organizationNames.set(id, name);
    if (rootOrgId) this.rootOrgIds.set(id, rootOrgId);
  }

  seedIdentity(id: string, name: string): void {
    this.identityNames.set(id, name);
  }

  attachResource(gatewayId: string): void {
    this.state.attached.add(gatewayId);
  }

  // For the pool store, which joins gateways the way Postgres does.
  findRecord(id: string): TGatewayRecord | undefined {
    const row = this.state.rows.get(id);
    return row ? { ...row } : undefined;
  }

  async findById(id: string): Promise<Gateway | null> {
    return restoreRow(this.state.rows.get(id));
  }

  async findWithOrgName(id: string): Promise<TGatewayWithOrgName | null> {
    const row = this.state.rows.get(id);
    if (!row) return null;
    const orgName = this.organizationNames.get(row.orgId);
    if (orgName === undefined) return null;
    return { ...Gateway.restore(row).toJSON(), orgName };
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }): Promise<Gateway | null> {
    const row = this.state.rows.get(id);
    return row && row.orgId === orgId ? Gateway.restore(row) : null;
  }

  async findByName({ orgId, name }: { orgId: string; name: string }): Promise<Gateway | null> {
    return restoreRow(this.all().find((row) => row.orgId === orgId && row.name === name));
  }

  async findByIdentity({ identityId, orgId }: { identityId: string; orgId?: string }): Promise<Gateway | null> {
    return restoreRow(
      this.all().find((row) => row.identityId === identityId && (orgId === undefined || row.orgId === orgId))
    );
  }

  async listByOrg(orgId: string): Promise<TGatewayListItem[]> {
    return this.all()
      .filter((row) => row.orgId === orgId)
      .map((row) => {
        const identityName = row.identityId ? this.identityNames.get(row.identityId) : undefined;
        return {
          ...Gateway.restore(row).toJSON(),
          identity: row.identityId ? { id: row.identityId, name: identityName as string } : null
        };
      });
  }

  async listByIds({ orgId, ids }: { orgId: string; ids: string[] }): Promise<Gateway[]> {
    const wanted = new Set(ids);
    return this.all()
      .filter((row) => row.orgId === orgId && wanted.has(row.id))
      .map((row) => Gateway.restore(row));
  }

  async listByRelay(relayId: string): Promise<Gateway[]> {
    return this.all()
      .filter((row) => row.relayId === relayId)
      .map((row) => Gateway.restore(row));
  }

  async countByOrg(orgId: string): Promise<number> {
    return this.all().filter((row) => row.orgId === orgId).length;
  }

  async insert(gateway: Gateway): Promise<void> {
    if (this.state.rows.has(gateway.id)) throw new Error(`Gateway ${gateway.id} already exists`);
    if (this.nameTaken(gateway.orgId, gateway.name) || this.identityTaken(gateway.identityId)) {
      throw new RuleViolationError({ message: `A gateway named "${gateway.name}" already exists` });
    }
    this.state.rows.set(gateway.id, gateway.toJSON());
  }

  async upsertForIdentity(gateway: Gateway): Promise<Gateway> {
    const existing = this.all().find((row) => gateway.identityId !== null && row.identityId === gateway.identityId);
    const taken = this.all().some(
      (row) => row.orgId === gateway.orgId && row.name === gateway.name && row.id !== existing?.id
    );
    if (taken) throw new RuleViolationError({ message: "A gateway with this name already exists" });
    const written = {
      orgId: gateway.orgId,
      name: gateway.name,
      identityId: gateway.identityId,
      cliVersion: gateway.cliVersion,
      cliVersionReportedAt: gateway.cliVersionReportedAt,
      relayId: gateway.relayId,
      directAddress: gateway.directAddress,
      directHeartbeat: null,
      heartbeat: null
    };
    const row: TGatewayRecord = existing
      ? { ...existing, ...written, updatedAt: new Date() }
      : { ...gateway.toJSON(), ...written };
    this.state.rows.set(row.id, row);
    return Gateway.restore(row);
  }

  async rename(id: string, name: string): Promise<Gateway | null> {
    const row = this.state.rows.get(id);
    if (!row) return null;
    if (this.all().some((other) => other.id !== id && other.orgId === row.orgId && other.name === name)) {
      throw new RuleViolationError({ message: `A gateway named "${name}" already exists` });
    }
    const updated = this.update(id, { name });
    return updated ? Gateway.restore(updated) : null;
  }

  async writeTransports({
    id,
    tokenVersion,
    transports
  }: {
    id: string;
    tokenVersion: number;
    transports: TGatewayTransportWrite;
  }): Promise<boolean> {
    const row = this.state.rows.get(id);
    if (!row || row.tokenVersion !== tokenVersion) return false;
    const { relayId, directAddress, heartbeat, directHeartbeat, cliVersion, cliVersionReportedAt } = transports;
    const columns: Partial<TGatewayRecord> = { relayId, directAddress, heartbeat, directHeartbeat };
    if (cliVersion !== undefined) columns.cliVersion = cliVersion;
    if (cliVersionReportedAt !== undefined) columns.cliVersionReportedAt = cliVersionReportedAt;
    if (transports.healthAlertedAt === null) columns.healthAlertedAt = null;
    this.update(id, columns);
    return true;
  }

  async saveAgentReport(
    id: string,
    report: {
      capabilities: unknown;
      cliVersion: string | null;
      cliVersionReportedAt: Date | null;
      reportedStatus?: TGatewayReportedStatus;
    }
  ): Promise<void> {
    const columns: Partial<TGatewayRecord> = {
      capabilities: report.capabilities,
      cliVersion: report.cliVersion,
      cliVersionReportedAt: report.cliVersionReportedAt
    };
    if (report.reportedStatus) {
      columns.reportedStatus = report.reportedStatus;
      columns.reportedStatusAt = new Date();
    }
    this.update(id, columns);
  }

  async saveProbeStatus(id: string, probeStatus: TGatewayProbeStatus, at: Date): Promise<void> {
    this.update(id, { probeStatus, probeStatusAt: at });
  }

  async recordProbe(
    id: string,
    { transport, at, heartbeatTTL }: { transport: "direct" | "relay" | "none"; at: Date; heartbeatTTL: number }
  ): Promise<void> {
    const columns: Partial<TGatewayRecord> = { heartbeatTTL };
    if (transport === "direct") columns.directHeartbeat = at;
    if (transport === "relay") columns.heartbeat = at;
    this.update(id, columns);
  }

  async bumpTokenVersion(id: string): Promise<number | null> {
    const row = this.state.rows.get(id);
    if (!row) return null;
    const updated = this.update(id, {
      tokenVersion: row.tokenVersion + 1,
      heartbeat: null,
      directHeartbeat: null,
      heartbeatTTL: null,
      reportedStatus: null,
      reportedStatusAt: null,
      probeStatus: null,
      probeStatusAt: null
    });
    return updated ? updated.tokenVersion : null;
  }

  async clearTransports(id: string): Promise<void> {
    this.update(id, {
      relayId: null,
      directAddress: null,
      reportedStatus: null,
      reportedStatusAt: null,
      probeStatus: null,
      probeStatusAt: null
    });
  }

  async saveEncryptedPamSessionKey(id: string, encryptedPamSessionKey: Buffer): Promise<void> {
    this.update(id, { encryptedPamSessionKey });
  }

  async delete(id: string): Promise<Gateway | null> {
    const row = this.state.rows.get(id);
    if (!row) return null;
    if (this.state.attached.has(id)) {
      throw new RuleViolationError({ message: "Failed to delete gateway because it is attached to active resources" });
    }
    this.state.rows.delete(id);
    return Gateway.restore(row);
  }

  async listOfflineDue(): Promise<{ id: string; orgId: string; name: string }[]> {
    const now = new Date();
    return this.all()
      .filter((row) => Gateway.restore(row).isOfflineAlertDue(now))
      .map(({ id, orgId, name }) => ({ id, orgId, name }));
  }

  // Postgres refuses this outside a transaction; the in-memory store cannot tell.
  async claimOfflineAlerts(ids: string[]): Promise<TGatewayOfflineClaim[]> {
    const now = new Date();
    const claimed: TGatewayOfflineClaim[] = [];
    for (const id of new Set(ids)) {
      const row = this.state.rows.get(id);
      const gateway = row ? Gateway.restore(row) : null;
      if (gateway && gateway.isOfflineAlertDue(now)) {
        this.update(id, { healthAlertedAt: now });
        claimed.push({
          id: gateway.id,
          orgId: gateway.orgId,
          name: gateway.name,
          lastSeenAt: gateway.lastSeenAt() as Date
        });
      }
    }
    return claimed;
  }

  async listUsageByRootOrg(): Promise<TGatewayRootOrgUsageCounts[]> {
    const now = new Date();
    const usage = new Map<string, TGatewayRootOrgUsageCounts>();
    for (const row of this.all()) {
      if (this.organizationNames.has(row.orgId)) {
        const rootOrgId = this.rootOrgIds.get(row.orgId) ?? row.orgId;
        const entry = usage.get(rootOrgId) ?? {
          rootOrgId,
          gateways: 0,
          reachableGateways: 0,
          directOnlyGateways: 0,
          relayOnlyGateways: 0,
          directAndRelayGateways: 0,
          gatewaysWithUnreportedCliVersion: 0,
          gatewaysWithUnknownCliVersion: 0,
          cliVersions: []
        };
        const hasDirect = Boolean(row.directAddress);
        const hasRelay = Boolean(row.relayId);
        entry.gateways += 1;
        if (Gateway.restore(row).isReachable(now)) entry.reachableGateways += 1;
        if (hasDirect && !hasRelay) entry.directOnlyGateways += 1;
        if (!hasDirect && hasRelay) entry.relayOnlyGateways += 1;
        if (hasDirect && hasRelay) entry.directAndRelayGateways += 1;
        if (!row.cliVersion && row.cliVersionReportedAt) entry.gatewaysWithUnreportedCliVersion += 1;
        if (!row.cliVersion && !row.cliVersionReportedAt) entry.gatewaysWithUnknownCliVersion += 1;
        if (row.cliVersion && !entry.cliVersions.includes(row.cliVersion)) entry.cliVersions.push(row.cliVersion);
        usage.set(rootOrgId, entry);
      }
    }
    return [...usage.values()];
  }

  snapshot(): unknown {
    return { rows: new Map(this.state.rows), attached: new Set(this.state.attached) };
  }

  restore(snapshot: unknown): void {
    const { rows, attached } = snapshot as TGatewayStoreState;
    this.state = { rows: new Map(rows), attached: new Set(attached) };
  }

  private all(): TGatewayRecord[] {
    return [...this.state.rows.values()];
  }

  private nameTaken(orgId: string, name: string): boolean {
    return this.all().some((row) => row.orgId === orgId && row.name === name);
  }

  private identityTaken(identityId: string | null): boolean {
    return identityId !== null && this.all().some((row) => row.identityId === identityId);
  }

  private update(id: string, columns: Partial<TGatewayRecord>): TGatewayRecord | null {
    if (!isUuidV4(id)) return null;
    const row = this.state.rows.get(id);
    if (!row) return null;
    const updated = { ...row, ...columns, updatedAt: new Date() };
    this.state.rows.set(id, updated);
    return updated;
  }
}
