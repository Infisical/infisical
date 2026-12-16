import { RuleViolationError } from "@app/domains/lib/errors";

import { Relay, TRelayRecord } from "../models/relay";
import { TRelayListFilter, TRelayStore } from "../services/dependencies";

// Postgres treats NULL orgIds as distinct in the (orgId, name) unique index, so only org relay names conflict.
const sameName = (a: TRelayRecord, b: TRelayRecord) => Boolean(a.orgId) && a.orgId === b.orgId && a.name === b.name;

export class InMemoryRelayStore implements TRelayStore {
  private rows: TRelayRecord[] = [];

  // Sub-org id -> root org id; an org not listed is a root org. Postgres reads this from organizations.
  private readonly rootOrgIds = new Map<string, string>();

  seedSubOrganization(id: string, rootOrgId: string): void {
    this.rootOrgIds.set(id, rootOrgId);
  }

  async findById(id: string): Promise<Relay | null> {
    return this.restoreFirst((row) => row.id === id);
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }): Promise<Relay | null> {
    return this.restoreFirst((row) => row.id === id && row.orgId === orgId);
  }

  async findByName({ name, orgId }: { name: string; orgId: string | null }): Promise<Relay | null> {
    return this.restoreFirst((row) => row.name === name && (row.orgId ?? null) === orgId);
  }

  async findByIdentity({ identityId, orgId }: { identityId: string; orgId: string }): Promise<Relay | null> {
    return this.restoreFirst((row) => row.identityId === identityId && row.orgId === orgId);
  }

  async list({ orgId }: TRelayListFilter): Promise<Relay[]> {
    return this.rows.filter((row) => (row.orgId ?? null) === orgId).map((row) => Relay.restore({ ...row }));
  }

  async listHeartbeatStale(): Promise<Relay[]> {
    const now = new Date();
    return this.rows.map((row) => Relay.restore({ ...row })).filter((relay) => relay.isHeartbeatStale(now));
  }

  async insert(relay: Relay): Promise<void> {
    const record = relay.toJSON();
    if (this.rows.some((row) => row.id === record.id || sameName(row, record))) {
      throw new RuleViolationError({ message: `A relay named "${record.name}" already exists` });
    }
    this.rows.push(record);
  }

  async countInOrgTree(rootOrgId: string): Promise<number> {
    return this.rows.filter((row) => row.orgId && (this.rootOrgIds.get(row.orgId) ?? row.orgId) === rootOrgId).length;
  }

  async updateHost(id: string, host: string): Promise<Relay | null> {
    return this.update(id, () => ({ host }));
  }

  async recordHeartbeat(id: string, at: Date): Promise<void> {
    await this.update(id, () => ({ heartbeat: at }));
  }

  async markHealthAlerted(ids: string[], at: Date): Promise<void> {
    await Promise.all(ids.map((id) => this.update(id, () => ({ healthAlertedAt: at }))));
  }

  async bumpTokenVersion(id: string): Promise<number | null> {
    const relay = await this.update(id, (row) => ({ tokenVersion: row.tokenVersion + 1, heartbeat: null }));
    return relay ? relay.tokenVersion : null;
  }

  async delete(id: string): Promise<Relay | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (!row) return null;
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    return Relay.restore(row);
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TRelayRecord[]).map((row) => ({ ...row }));
  }

  private restoreFirst(match: (row: TRelayRecord) => boolean): Relay | null {
    const row = this.rows.find(match);
    return row ? Relay.restore({ ...row }) : null;
  }

  // The relays table has an on-update trigger that stamps updatedAt.
  private async update(id: string, change: (row: TRelayRecord) => Partial<TRelayRecord>): Promise<Relay | null> {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index === -1) return null;
    const row = this.rows[index];
    this.rows[index] = { ...row, ...change(row), updatedAt: new Date() };
    return Relay.restore({ ...this.rows[index] });
  }
}
