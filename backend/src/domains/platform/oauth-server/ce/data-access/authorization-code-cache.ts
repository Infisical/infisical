import { z } from "zod";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthProductResource } from "@app/lib/auth/oauth";

import { AuthorizationCode } from "../models/authorization-code";
import { TAuthorizationCodeCache } from "../services/dependencies";

// Entries written by previous-release pods have these fields and nothing else that matters. `resourceKind` came later:
// an older pod neither writes nor reads it.
const AuthorizationCodePayloadSchema = z.object({
  clientId: z.string(),
  orgId: z.string(),
  userId: z.string(),
  authMethod: z.nativeEnum(AuthMethod),
  issuingRootOrgId: z.string().optional(),
  isMfaVerified: z.boolean().optional(),
  mfaMethod: z.nativeEnum(MfaMethod).optional(),
  tokenVersionId: z.string(),
  redirectUri: z.string(),
  codeChallenge: z.string().optional(),
  codeChallengeMethod: z.literal("S256").optional(),
  scopes: z.array(z.string()).optional(),
  resource: z.string().optional(),
  resourceKind: z.nativeEnum(OauthProductResource).optional()
});

// Key name, TTL and JSON shape are frozen: pods of the previous release read and write the same entries during a rolling
// deploy. A code issued by one can be redeemed at another.
export class AuthorizationCodeCache implements TAuthorizationCodeCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async put(code: AuthorizationCode): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.OauthAuthorizationCode(code.code),
      KeyStoreTtls.OauthAuthorizationCodeInSeconds,
      JSON.stringify(code.toJSON())
    );
  }

  // Reads, then deletes before anything else looks at the payload, so a code that fails any later check is still spent.
  // The two steps are not atomic: two requests racing on one code can both read it.
  async consume(code: string): Promise<AuthorizationCode | null> {
    const key = KeyStorePrefixes.OauthAuthorizationCode(code);
    const raw = await this.keyStore.getItem(key);
    if (!raw) return null;

    await this.keyStore.deleteItem(key);

    return AuthorizationCode.restore(code, AuthorizationCodePayloadSchema.parse(JSON.parse(raw)));
  }
}
