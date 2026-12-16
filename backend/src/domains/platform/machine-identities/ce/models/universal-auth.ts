import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";

import { AccessTokenPolicy, TTrustedIp } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { LockoutPolicy, TLockoutPolicyRecord } from "./lockout-policy";

export type TUniversalAuthRecord = TAuthMethodConfigRecord &
  TLockoutPolicyRecord & {
    clientId: string;
    // Where a client secret may be presented from, separate from where its access tokens may be used.
    clientSecretTrustedIps: TTrustedIp[];
  };

// An identity's Universal Auth config: its client ID, where its client secrets may log in from, and its lockout.
export class UniversalAuth {
  private constructor(private record: TUniversalAuthRecord) {}

  static create(
    {
      identityId,
      policy,
      clientSecretTrustedIps,
      lockout
    }: {
      identityId: string;
      policy: AccessTokenPolicy;
      clientSecretTrustedIps: TTrustedIp[];
      lockout: TLockoutPolicyRecord;
    },
    now: Date = new Date()
  ): UniversalAuth {
    return new UniversalAuth({
      ...newAuthMethodConfigRecord(identityId, policy, now),
      ...lockout,
      clientId: randomUUID(),
      clientSecretTrustedIps
    });
  }

  static restore(record: TUniversalAuthRecord): UniversalAuth {
    return new UniversalAuth({
      ...record,
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])],
      clientSecretTrustedIps: [...(record.clientSecretTrustedIps ?? [])]
    });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get clientId(): string {
    return this.record.clientId;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get version(): string | null {
    return this.record.version;
  }

  get lockoutPolicy(): LockoutPolicy {
    return LockoutPolicy.restore(this.record);
  }

  // One lockout counter per client ID.
  get lockoutSelector(): { identityId: string; authMethod: IdentityAuthMethod; slug: string } {
    return { identityId: this.record.identityId, authMethod: IdentityAuthMethod.UNIVERSAL_AUTH, slug: this.clientId };
  }

  assertClientIpTrusted(ipAddress: string): void {
    AccessTokenPolicy.assertIpTrusted(ipAddress, this.record.clientSecretTrustedIps);
  }

  // A field left out keeps its value.
  update(
    {
      clientSecretTrustedIps,
      lockout
    }: { clientSecretTrustedIps?: TTrustedIp[]; lockout: Partial<TLockoutPolicyRecord> },
    policy: AccessTokenPolicy
  ): void {
    this.record = {
      ...this.record,
      ...policy.toJSON(),
      clientSecretTrustedIps: clientSecretTrustedIps ?? this.record.clientSecretTrustedIps,
      lockoutEnabled: lockout.lockoutEnabled ?? this.record.lockoutEnabled,
      lockoutThreshold: lockout.lockoutThreshold ?? this.record.lockoutThreshold,
      lockoutDurationSeconds: lockout.lockoutDurationSeconds ?? this.record.lockoutDurationSeconds,
      lockoutCounterResetSeconds: lockout.lockoutCounterResetSeconds ?? this.record.lockoutCounterResetSeconds
    };
  }

  toJSON(): TUniversalAuthRecord {
    return {
      ...this.record,
      accessTokenTrustedIps: [...this.record.accessTokenTrustedIps],
      clientSecretTrustedIps: [...this.record.clientSecretTrustedIps]
    };
  }
}
