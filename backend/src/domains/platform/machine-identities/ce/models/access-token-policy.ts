import net from "node:net";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { extractIPDetails, IPType, isValidIpOrCidr } from "@app/lib/ip";

// A trusted IP as the method tables store it: a single address has no prefix.
export type TTrustedIp = {
  ipAddress: string;
  type: IPType;
  prefix?: number;
};

export type TAccessTokenPolicyRecord = {
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  // 0 for standard TTL and max TTL; above 0 the token is periodic and the period is its TTL.
  accessTokenPeriod: number;
  accessTokenTrustedIps: TTrustedIp[];
};

// Which existing value stands in for a TTL an update leaves out when the update checks TTL against max TTL. The auth
// methods disagree today and the move keeps each one's check.
export enum MissingTtlFallback {
  // Universal Auth, Token Auth, AWS, Azure, GCP, JWT, Kubernetes, OIDC.
  ExistingMaxTtl = "existing-max-ttl",
  // AliCloud, LDAP, OCI, SPIFFE, TLS certificate.
  ExistingTtl = "existing-ttl"
}

// The noun in the plan-restriction message: Universal Auth says "service token" for both of its lists.
export enum TrustedIpsSubject {
  AccessToken = "access token",
  ServiceToken = "service token"
}

const WILDCARD_IPS = new Set(["0.0.0.0/0", "::/0"]);

const TTL_ABOVE_MAX_MESSAGE = "Access token TTL cannot be greater than max TTL";
const INVALID_IP_MESSAGE = "The IP is not a valid IPv4, IPv6, or CIDR block";
const UNTRUSTED_IP_MESSAGE = "You are not allowed to access this resource from the current IP address";

type TAccessTokenPolicyChanges = Partial<Omit<TAccessTokenPolicyRecord, "accessTokenTrustedIps">> & {
  accessTokenTrustedIps?: TTrustedIp[];
};

// The token settings every auth method configures. Immutable: an update returns a new policy.
export class AccessTokenPolicy {
  private constructor(
    private readonly ttl: number,
    private readonly maxTtl: number,
    private readonly numUsesLimit: number,
    private readonly period: number,
    private readonly trustedIps: readonly TTrustedIp[]
  ) {}

  static create(record: TAccessTokenPolicyRecord): AccessTokenPolicy {
    if (record.accessTokenMaxTTL > 0 && record.accessTokenTTL > record.accessTokenMaxTTL) {
      throw new RuleViolationError({ message: TTL_ABOVE_MAX_MESSAGE });
    }
    return AccessTokenPolicy.restore(record);
  }

  static restore(record: TAccessTokenPolicyRecord): AccessTokenPolicy {
    return new AccessTokenPolicy(
      Number(record.accessTokenTTL) || 0,
      Number(record.accessTokenMaxTTL) || 0,
      Number(record.accessTokenNumUsesLimit) || 0,
      Number(record.accessTokenPeriod) || 0,
      Object.freeze([...(record.accessTokenTrustedIps ?? [])])
    );
  }

  // Parses the trusted IPs a caller sent, in order: per IP, the plan check first (the two wildcards are always
  // allowed), then the format.
  static parseTrustedIps(
    ips: { ipAddress: string }[],
    { isIpAllowlistingAllowed, subject }: { isIpAllowlistingAllowed: boolean; subject: TrustedIpsSubject }
  ): TTrustedIp[] {
    return ips.map(({ ipAddress }) => {
      if (!isIpAllowlistingAllowed && !WILDCARD_IPS.has(ipAddress)) {
        throw new RuleViolationError({
          message: `Failed to add IP access range to ${subject} due to plan restriction. Upgrade plan to add IP access range.`
        });
      }
      if (!isValidIpOrCidr(ipAddress)) throw new RuleViolationError({ message: INVALID_IP_MESSAGE });
      return extractIPDetails(ipAddress);
    });
  }

  // Same reading as the legacy hasNonWildcardTrustedIps: it compares the stored address with the wildcard strings, and a
  // stored wildcard is "0.0.0.0" with prefix 0, so a parsed wildcard still counts as restricting. Kept because the
  // answer sets the token's ipRestrictionEnabled claim.
  static restrictsIps(trustedIps: readonly TTrustedIp[] | null | undefined): boolean {
    return Boolean(trustedIps?.some((ip) => !WILDCARD_IPS.has(ip.ipAddress)));
  }

  // Same check and message as the legacy checkIPAgainstBlocklist, as a domain refusal.
  static assertIpTrusted(ipAddress: string, trustedIps: readonly TTrustedIp[]): void {
    const blockList = new net.BlockList();
    trustedIps.forEach((trustedIp) => {
      if (trustedIp.prefix !== undefined) blockList.addSubnet(trustedIp.ipAddress, trustedIp.prefix, trustedIp.type);
      else blockList.addAddress(trustedIp.ipAddress, trustedIp.type);
    });
    if (!blockList.check(ipAddress, extractIPDetails(ipAddress).type)) {
      throw new PermissionDeniedError({ message: UNTRUSTED_IP_MESSAGE });
    }
  }

  get accessTokenTTL(): number {
    return this.ttl;
  }

  get accessTokenMaxTTL(): number {
    return this.maxTtl;
  }

  get accessTokenNumUsesLimit(): number {
    return this.numUsesLimit;
  }

  get accessTokenPeriod(): number {
    return this.period;
  }

  get accessTokenTrustedIps(): TTrustedIp[] {
    return [...this.trustedIps];
  }

  isPeriodic(): boolean {
    return this.period > 0;
  }

  // What issuance works from: a periodic token's TTL is its period and it has no max TTL.
  requestedTtls(): { requestedTTL: number; requestedMaxTTL: number } {
    if (this.isPeriodic()) return { requestedTTL: this.period, requestedMaxTTL: 0 };
    return { requestedTTL: this.ttl, requestedMaxTTL: this.maxTtl };
  }

  restrictsIps(): boolean {
    return AccessTokenPolicy.restrictsIps(this.trustedIps);
  }

  // Applies a partial update. A field left out keeps its value. The TTL check keeps the legacy `||` reading, so 0 counts
  // as "not sent" there, and the method picks which existing value stands in for a TTL left out.
  update(changes: TAccessTokenPolicyChanges, fallback: MissingTtlFallback): AccessTokenPolicy {
    const maxTtl = changes.accessTokenMaxTTL || this.maxTtl;
    const ttl = changes.accessTokenTTL || (fallback === MissingTtlFallback.ExistingTtl ? this.ttl : this.maxTtl);
    if (maxTtl > 0 && ttl > maxTtl) throw new RuleViolationError({ message: TTL_ABOVE_MAX_MESSAGE });

    return AccessTokenPolicy.restore({
      accessTokenTTL: changes.accessTokenTTL ?? this.ttl,
      accessTokenMaxTTL: changes.accessTokenMaxTTL ?? this.maxTtl,
      accessTokenNumUsesLimit: changes.accessTokenNumUsesLimit ?? this.numUsesLimit,
      accessTokenPeriod: changes.accessTokenPeriod ?? this.period,
      accessTokenTrustedIps: changes.accessTokenTrustedIps ?? this.accessTokenTrustedIps
    });
  }

  toJSON(): TAccessTokenPolicyRecord {
    return {
      accessTokenTTL: this.ttl,
      accessTokenMaxTTL: this.maxTtl,
      accessTokenNumUsesLimit: this.numUsesLimit,
      accessTokenPeriod: this.period,
      accessTokenTrustedIps: this.accessTokenTrustedIps
    };
  }
}
