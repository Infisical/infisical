import { IdentityAuthMethod } from "@app/db/schemas";

import { TTrustedIp } from "../models/access-token-policy";
import { Identity, TIdentityRecord } from "../models/identity";
import { TIdentityStore } from "../services/dependencies";

export class InMemoryIdentityStore implements TIdentityStore {
  private rows = new Map<string, TIdentityRecord>();

  // identityId -> auth method -> the trusted IPs of the identity's row in that method's table.
  private trustedIps = new Map<string, Map<IdentityAuthMethod, TTrustedIp[] | null>>();

  async findById(identityId: string): Promise<Identity | null> {
    const row = this.rows.get(identityId);
    return row ? Identity.restore({ ...row }) : null;
  }

  async insert(identity: Identity): Promise<void> {
    if (this.rows.has(identity.id)) throw new Error(`duplicate identity ${identity.id}`);
    this.rows.set(identity.id, identity.toJSON());
  }

  async update(identity: Identity): Promise<void> {
    const row = this.rows.get(identity.id);
    if (!row) return;
    const { name, hasDeleteProtection } = identity.toJSON();
    this.rows.set(identity.id, { ...row, name, hasDeleteProtection, updatedAt: new Date() });
  }

  async deleteById(identityId: string): Promise<boolean> {
    this.trustedIps.delete(identityId);
    return this.rows.delete(identityId);
  }

  async findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null> {
    return this.trustedIps.get(identityId)?.get(authMethod) ?? null;
  }

  // Stands in for a row in the auth method's table.
  attachAuthMethod(identityId: string, authMethod: IdentityAuthMethod, trustedIps: TTrustedIp[] | null): void {
    const methods = this.trustedIps.get(identityId) ?? new Map<IdentityAuthMethod, TTrustedIp[] | null>();
    methods.set(authMethod, trustedIps);
    this.trustedIps.set(identityId, methods);
  }

  snapshot(): unknown {
    return {
      rows: new Map([...this.rows].map(([id, row]) => [id, { ...row }])),
      trustedIps: new Map([...this.trustedIps].map(([id, methods]) => [id, new Map(methods)]))
    };
  }

  restore(snapshot: unknown): void {
    const { rows, trustedIps } = snapshot as {
      rows: Map<string, TIdentityRecord>;
      trustedIps: Map<string, Map<IdentityAuthMethod, TTrustedIp[] | null>>;
    };
    this.rows = new Map([...rows].map(([id, row]) => [id, { ...row }]));
    this.trustedIps = new Map([...trustedIps].map(([id, methods]) => [id, new Map(methods)]));
  }
}
