import { IdentityAuthMethod } from "@app/db/schemas";

import { TTrustedIp } from "../models/access-token-policy";
import { TAuthMethodTrustedIps } from "../services/dependencies";

// The trusted IPs of identities' auth method rows, for tests of token validation that need no method store.
export class InMemoryAuthMethodTrustedIps implements TAuthMethodTrustedIps {
  private readonly trustedIps = new Map<string, TTrustedIp[] | null>();

  async findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null> {
    return this.trustedIps.get(`${identityId}:${authMethod}`) ?? null;
  }

  set(identityId: string, authMethod: IdentityAuthMethod, trustedIps: TTrustedIp[] | null): void {
    this.trustedIps.set(`${identityId}:${authMethod}`, trustedIps);
  }
}
