import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { TrackedRecord } from "./tracked-record";

export type TTokenAuthRecord = TAuthMethodConfigRecord;

// An identity's Token Auth config: the policy the tokens an admin creates for it are issued with.
export class TokenAuth extends TrackedRecord<TTokenAuthRecord> {
  private constructor(record: TTokenAuthRecord) {
    super(record);
  }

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

  update(policy: AccessTokenPolicy): void {
    this.setWhereChanged(policy.toJSON());
  }

  toJSON(): TTokenAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
