import type { TPublicJwk } from "@app/lib/crypto/sign";

export type TPublicJwks = { keys: TPublicJwk[] };

export type TPublicJwksCache = {
  get(keyId: string): Promise<TPublicJwks | null>;
  set(keyId: string, jwks: TPublicJwks): Promise<void>;
  // Never throws.
  clear(keyId: string): Promise<void>;
};
