import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { TrackedRecord } from "./tracked-record";

export type TOciAuthRecord = TAuthMethodConfigRecord & {
  // Always "iam": the caller signs a GetUser request with its user API key.
  type: string;
  tenancyOcid: string;
  // Comma separated, matched exactly; null does not restrict.
  allowedUsernames: string | null;
};

export type TOciAuthSettings = Pick<TOciAuthRecord, "tenancyOcid" | "allowedUsernames">;

// The OCI user OCI Identity answered for the signed GetUser request.
export type TOciCaller = { compartmentId: string; name: string };

// Why a verified caller may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TOciCallerRefusal = { reasonCode: string; message: string };

// An identity's OCI Auth config: which tenancy, and which users in it, may log in as it.
export class OciAuth extends TrackedRecord<TOciAuthRecord> {
  private constructor(record: TOciAuthRecord) {
    super(record);
  }

  static create(
    {
      identityId,
      policy,
      tenancyOcid,
      allowedUsernames
    }: TOciAuthSettings & {
      identityId: string;
      policy: AccessTokenPolicy;
    },
    now: Date = new Date()
  ): OciAuth {
    return new OciAuth({
      ...newAuthMethodConfigRecord(identityId, policy, now),
      type: "iam",
      tenancyOcid,
      allowedUsernames
    });
  }

  static restore(record: TOciAuthRecord): OciAuth {
    return new OciAuth({ ...record, accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])] });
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

  // Both settings are always written: a null username list clears the restriction.
  update({ tenancyOcid, allowedUsernames }: TOciAuthSettings, policy: AccessTokenPolicy): void {
    this.set({ tenancyOcid, allowedUsernames });
    this.setWhereChanged(policy.toJSON());
  }

  // Null when the caller may log in.
  findCallerRefusal({ compartmentId, name }: TOciCaller): TOciCallerRefusal | null {
    const { tenancyOcid, allowedUsernames } = this.record;
    if (compartmentId !== tenancyOcid) {
      return { reasonCode: "tenancy_not_allowed", message: "Access denied: OCI account isn't part of tenancy." };
    }
    if (allowedUsernames && !allowedUsernames.split(",").some((username) => username.trim() === name)) {
      return { reasonCode: "username_not_allowed", message: "Access denied: OCI account username not allowed." };
    }
    return null;
  }

  toJSON(): TOciAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
