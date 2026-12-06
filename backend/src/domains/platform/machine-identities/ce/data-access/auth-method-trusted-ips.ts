import { IdentityAuthMethod } from "@app/db/schemas";

import { TTrustedIp } from "../models/access-token-policy";
import { TAuthMethodTrustedIps, TTrustedIpsReaders } from "../services/dependencies";

// Token validation's trusted IP read, answered by the store of the token's auth method.
export class AuthMethodTrustedIps implements TAuthMethodTrustedIps {
  constructor(private readonly readers: TTrustedIpsReaders) {}

  async findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null> {
    return this.readers[authMethod].findTrustedIps(identityId);
  }
}
