import { JSONWebKeySet, JWK } from "jose";
import picomatch from "picomatch";
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";

// Frozen: the values the identity_spiffe_auths.configurationType column holds and the API's profile names.
export enum SpiffeTrustBundleProfile {
  STATIC = "static",
  HTTPS_WEB_BUNDLE = "https_web_bundle"
}

// FIPS 140-2 approved JWT signing algorithms only: EdDSA and other non-NIST algorithms fail opaquely in FIPS mode.
export const FIPS_APPROVED_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512"
];

// The refresh interval a remote bundle's cache falls back to when the row holds none.
const DEFAULT_CACHE_REFRESH_SECONDS = 3600;

// What a new remote config stores when the caller sent no refresh hint.
export const DEFAULT_BUNDLE_REFRESH_HINT_SECONDS = 300;

const SPIFFE_ID_REGEX = new RE2("^spiffe:\\/\\/([^/]+)(\\/.*)?");

export const isValidSpiffeId = (value: string): boolean => SPIFFE_ID_REGEX.test(value);

export const extractTrustDomainFromSpiffeId = (spiffeId: string): string => {
  const match = SPIFFE_ID_REGEX.exec(spiffeId);
  if (!match) {
    throw new Error(`Invalid SPIFFE ID: ${spiffeId}`);
  }
  return match[1];
};

export const doesSpiffeIdMatchPattern = (spiffeId: string, patterns: string): boolean => {
  const patternList = patterns
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  return patternList.some((pattern) => picomatch.isMatch(spiffeId, pattern));
};

// SPIFFE bundles (`spire-server bundle show -format spiffe`, bundle endpoints) are JWKS with `use` set to the SVID
// type. JWT-SVID verification only needs the "jwt-svid" keys, and jose drops any key whose `use` is not "sig", so those
// keys are re-marked. Keys with `use: "sig"` or no `use` are kept so hand-converted RFC 7517 JWKS bundles keep working.
export const parseSpiffeBundleJwtAuthorities = (bundleJson: string): JSONWebKeySet => {
  let bundle: unknown;
  try {
    bundle = JSON.parse(bundleJson);
  } catch {
    throw new RuleViolationError({ message: "The SPIFFE trust bundle is not valid JSON" });
  }

  const keys = (bundle as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) {
    throw new RuleViolationError({ message: 'The SPIFFE trust bundle must be a JSON object with a "keys" array' });
  }

  const jwtAuthorities = keys
    .filter(
      (key): key is JWK =>
        typeof key === "object" &&
        key !== null &&
        !Array.isArray(key) &&
        ((key as JWK).use === undefined || (key as JWK).use === "jwt-svid" || (key as JWK).use === "sig")
    )
    .map((key) => ({ ...key, use: "sig" }));

  if (!jwtAuthorities.length) {
    throw new RuleViolationError({
      message:
        'The SPIFFE trust bundle contains no JWT-SVID signing keys. Expected at least one key with "use": "jwt-svid", as output by `spire-server bundle show -format spiffe`.'
    });
  }

  return { keys: jwtAuthorities };
};

export type TSpiffeTrustBundleDistribution =
  | {
      profile: SpiffeTrustBundleProfile.STATIC;
      bundle: string;
    }
  | {
      profile: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE;
      endpointUrl: string;
      caCert?: string;
      refreshHintSeconds?: number;
    };

export type TSpiffeTrustBundleDistributionResponse =
  | {
      profile: SpiffeTrustBundleProfile.STATIC;
      bundle: string;
    }
  | {
      profile: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE;
      endpointUrl: string;
      caCert: string;
      refreshHintSeconds: number;
      cachedBundleLastRefreshedAt: Date | null | undefined;
    };

export type TSpiffeAuthRecord = TAuthMethodConfigRecord & {
  trustDomain: string;
  // Comma separated globs.
  allowedSpiffeIds: string;
  // Comma separated.
  allowedAudiences: string;
  configurationType: string;
  // The static bundle, the remote endpoint's CA cert and the last fetched remote bundle, all under the identity's org
  // data key.
  encryptedCaBundleJwks?: Buffer | null;
  bundleEndpointUrl?: string | null;
  encryptedBundleEndpointCaCert?: Buffer | null;
  encryptedCachedBundleJwks?: Buffer | null;
  cachedBundleLastRefreshedAt?: Date | null;
  bundleRefreshHintSeconds: number;
};

export type TSpiffeAuthSettings = Omit<TSpiffeAuthRecord, keyof TAuthMethodConfigRecord>;

// Buffers come back from structuredClone as plain Uint8Arrays.
const toBuffer = (value: Uint8Array | null | undefined) =>
  value && !Buffer.isBuffer(value) ? Buffer.from(value) : value;

// An identity's SPIFFE Auth config: the trust bundle its JWT-SVIDs are verified against and which SPIFFE IDs may log in.
export class SpiffeAuth {
  private constructor(private record: TSpiffeAuthRecord) {}

  static create(
    { identityId, policy, ...settings }: TSpiffeAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): SpiffeAuth {
    return new SpiffeAuth({
      ...newAuthMethodConfigRecord(identityId, policy, now),
      encryptedCachedBundleJwks: null,
      cachedBundleLastRefreshedAt: null,
      ...settings
    });
  }

  static restore(record: TSpiffeAuthRecord): SpiffeAuth {
    return new SpiffeAuth({
      ...record,
      encryptedCaBundleJwks: toBuffer(record.encryptedCaBundleJwks),
      encryptedBundleEndpointCaCert: toBuffer(record.encryptedBundleEndpointCaCert),
      encryptedCachedBundleJwks: toBuffer(record.encryptedCachedBundleJwks),
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])]
    });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get isStatic(): boolean {
    return this.record.configurationType === SpiffeTrustBundleProfile.STATIC;
  }

  get encryptedCaBundleJwks(): Buffer | null | undefined {
    return this.record.encryptedCaBundleJwks;
  }

  get bundleEndpointUrl(): string | null | undefined {
    return this.record.bundleEndpointUrl;
  }

  get encryptedBundleEndpointCaCert(): Buffer | null | undefined {
    return this.record.encryptedBundleEndpointCaCert;
  }

  get encryptedCachedBundleJwks(): Buffer | null | undefined {
    return this.record.encryptedCachedBundleJwks;
  }

  get allowedAudiences(): string[] {
    return this.record.allowedAudiences
      .split(",")
      .map((audience) => audience.trim())
      .filter(Boolean);
  }

  // The remote bundle last fetched, while it is younger than the bundle's refresh hint.
  isCachedBundleFresh(now: Date = new Date()): boolean {
    if (!this.record.encryptedCachedBundleJwks) return false;
    const refreshIntervalMs = (this.record.bundleRefreshHintSeconds || DEFAULT_CACHE_REFRESH_SECONDS) * 1000;
    const lastRefreshed = this.record.cachedBundleLastRefreshedAt
      ? new Date(this.record.cachedBundleLastRefreshedAt).getTime()
      : 0;
    return now.getTime() - lastRefreshed < refreshIntervalMs;
  }

  // Whether a verified JWT-SVID's subject is a SPIFFE ID in the trust domain that matches an allowed pattern.
  allowsSvid(tokenData: Record<string, unknown>): boolean {
    const tokenSub = tokenData.sub as string;
    if (!tokenSub || !isValidSpiffeId(tokenSub)) return false;
    if (extractTrustDomainFromSpiffeId(tokenSub) !== this.record.trustDomain) return false;
    return doesSpiffeIdMatchPattern(tokenSub, this.record.allowedSpiffeIds);
  }

  // A setting left out keeps its value; null clears it.
  update(settings: Partial<TSpiffeAuthSettings>, policy: AccessTokenPolicy): void {
    const changes = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
    this.record = { ...this.record, ...changes, ...policy.toJSON() };
  }

  // The trust bundle as the API answers it, from the decrypted static bundle and endpoint CA cert.
  trustBundleDistribution(
    decryptedJwks: string,
    decryptedCaCert: string,
    cachedBundleLastRefreshedAt = this.record.cachedBundleLastRefreshedAt
  ): TSpiffeTrustBundleDistributionResponse {
    if (this.isStatic) {
      return { profile: SpiffeTrustBundleProfile.STATIC, bundle: decryptedJwks };
    }
    return {
      profile: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE,
      endpointUrl: this.record.bundleEndpointUrl || "",
      caCert: decryptedCaCert,
      refreshHintSeconds: this.record.bundleRefreshHintSeconds,
      cachedBundleLastRefreshedAt
    };
  }

  toJSON(): TSpiffeAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
