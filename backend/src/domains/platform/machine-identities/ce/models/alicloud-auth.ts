import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { TrackedRecord } from "./tracked-record";

export type TAliCloudAuthRecord = TAuthMethodConfigRecord & {
  // Always "iam": the caller signs an STS GetCallerIdentity request with its RAM credentials.
  type: string;
  // Comma separated RAM user or role ARNs, matched exactly.
  allowedArns: string;
};

export type TAliCloudAuthSettings = Pick<TAliCloudAuthRecord, "allowedArns">;

// The RAM principal Alibaba Cloud STS says signed the request.
export type TAliCloudCaller = { arn: string };

// Why a verified caller may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TAliCloudCallerRefusal = { reasonCode: string; message: string };

// An identity's Alibaba Cloud Auth config: which RAM users and roles may log in as it. The table has no
// accessTokenPeriod column, so its tokens are never periodic.
export class AliCloudAuth extends TrackedRecord<TAliCloudAuthRecord> {
  private constructor(record: TAliCloudAuthRecord) {
    super(record);
  }

  static create(
    { identityId, policy, allowedArns }: TAliCloudAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): AliCloudAuth {
    return new AliCloudAuth({ ...newAuthMethodConfigRecord(identityId, policy, now), type: "iam", allowedArns });
  }

  static restore(record: TAliCloudAuthRecord): AliCloudAuth {
    return new AliCloudAuth({ ...record, accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])] });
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

  update({ allowedArns }: TAliCloudAuthSettings, policy: AccessTokenPolicy): void {
    this.set({ allowedArns });
    this.setWhereChanged(policy.toJSON());
  }

  // Null when the caller may log in.
  findCallerRefusal({ arn }: TAliCloudCaller): TAliCloudCallerRefusal | null {
    const { allowedArns } = this.record;
    if (allowedArns && !allowedArns.split(",").some((allowedArn) => allowedArn.trim() === arn)) {
      return { reasonCode: "arn_not_allowed", message: "Access denied: Alibaba Cloud account ARN not allowed." };
    }
    return null;
  }

  toJSON(): TAliCloudAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
