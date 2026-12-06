import { IdentityAuthMethod } from "@app/db/schemas";

import { TTrustedIp } from "../models/access-token-policy";
import { TIdentityStore, TTrustedIpsReaders } from "../services/dependencies";

// Token validation's trusted IP read: a migrated method's own store, else the identity store's query over the tables
// of the methods not yet migrated.
export class AuthMethodTrustedIps implements Pick<TIdentityStore, "findTrustedIpsByAuthMethod"> {
  constructor(
    private readonly readers: TTrustedIpsReaders,
    private readonly fallback: Pick<TIdentityStore, "findTrustedIpsByAuthMethod">
  ) {}

  async findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null> {
    const reader = this.readers[authMethod];
    if (reader) return reader.findTrustedIps(identityId);
    return this.fallback.findTrustedIpsByAuthMethod(identityId, authMethod);
  }
}
