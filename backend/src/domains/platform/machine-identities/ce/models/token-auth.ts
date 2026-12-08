import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";

export type TTokenAuthRecord = TAuthMethodConfigRecord;

// An identity's Token Auth config: the policy the tokens an admin creates for it are issued with.
export class TokenAuth {
  private constructor(private record: TTokenAuthRecord) {}

  static create(
    { identityId, policy }: { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): TokenAuth {
    return new TokenAuth(newAuthMethodConfigRecord(identityId, policy, now));
  }

  static restore(record: TTokenAuthRecord): TokenAuth {
    return new TokenAuth({ ...record, accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])] });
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

  get version(): string | null {
    return this.record.version;
  }

  update(policy: AccessTokenPolicy): void {
    this.record = { ...this.record, ...policy.toJSON() };
  }

  toJSON(): TTokenAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
