import { IdentityAuthMethod } from "@app/db/schemas";

import { TTrustedIp } from "../models/access-token-policy";
import { TAuthMethodTrustedIps, TTrustedIpsReaders } from "../services/dependencies";

// Token validation's trusted IP read, answered by the store of the token's auth method.
export class AuthMethodTrustedIps implements TAuthMethodTrustedIps {
  constructor(private readonly readers: TTrustedIpsReaders) {}

  async findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null> {
    // A token's authMethod comes from its claims, which an older release may have written with a method that has no
    // table; legacy read those as no trusted IPs.
    const reader = this.readers[authMethod] as TTrustedIpsReaders[IdentityAuthMethod] | undefined;
    return reader ? reader.findTrustedIps(identityId) : null;
  }
}
