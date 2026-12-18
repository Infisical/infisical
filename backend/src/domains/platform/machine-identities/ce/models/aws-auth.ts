import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { extractPrincipalArn, isAwsRootPrincipalArn } from "@app/lib/credential-checks/aws";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";

export type TAwsAuthRecord = TAuthMethodConfigRecord & {
  type: string;
  stsEndpoint: string;
  // Comma separated; an empty list does not restrict.
  allowedPrincipalArns: string;
  allowedAccountIds: string;
};

export type TAwsAuthSettings = Pick<TAwsAuthRecord, "stsEndpoint" | "allowedPrincipalArns" | "allowedAccountIds">;

// The STS caller a login proved it is.
export type TAwsCaller = { accountId: string; arn: string };

// Why a verified caller may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TAwsCallerRefusal = { reasonCode: string; message: string; principalArn?: string };

const AWS_TRUST_BINDING_REQUIRED_MESSAGE = "Configure at least one allowed AWS account ID or principal ARN.";

const splitList = (list: string) => list.split(",").map((entry) => entry.trim());

// "arn:aws:iam::123456789012:*" matches every principal of the account; the rest of the pattern is literal.
const principalArnPattern = (principalArn: string) =>
  new RE2(`^${principalArn.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);

// An identity's AWS Auth config: which STS callers may log in as it.
export class AwsAuth {
  private constructor(private record: TAwsAuthRecord) {}

  // Login only checks the lists that are set, so an empty pair would admit any valid AWS principal.
  static hasTrustBinding({ allowedAccountIds, allowedPrincipalArns }: Partial<TAwsAuthSettings>): boolean {
    return Boolean(allowedAccountIds?.trim()) || Boolean(allowedPrincipalArns?.trim());
  }

  static create(
    { identityId, policy, ...settings }: TAwsAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): AwsAuth {
    AwsAuth.assertTrustBinding(settings);
    return new AwsAuth({ ...newAuthMethodConfigRecord(identityId, policy, now), type: "iam", ...settings });
  }

  static restore(record: TAwsAuthRecord): AwsAuth {
    return new AwsAuth({ ...record, accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])] });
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

  hasTrustBinding(): boolean {
    return AwsAuth.hasTrustBinding(this.record);
  }

  // A list left out keeps its value; the result must still bind the identity to an account or principal.
  update(settings: Partial<TAwsAuthSettings>, policy: AccessTokenPolicy): void {
    const next = {
      stsEndpoint: settings.stsEndpoint ?? this.record.stsEndpoint,
      allowedPrincipalArns: settings.allowedPrincipalArns ?? this.record.allowedPrincipalArns,
      allowedAccountIds: settings.allowedAccountIds ?? this.record.allowedAccountIds
    };
    AwsAuth.assertTrustBinding(next);
    this.record = { ...this.record, ...next, ...policy.toJSON() };
  }

  // Null when the caller may log in.
  findCallerRefusal({ accountId, arn }: TAwsCaller): TAwsCallerRefusal | null {
    const { allowedAccountIds, allowedPrincipalArns } = this.record;
    // A root ARN has no type/name part for the principal checks below to parse, and root credentials should not be
    // used by workloads.
    if (isAwsRootPrincipalArn(arn)) {
      return {
        reasonCode: "root_principal_not_supported",
        message: "Access denied: AWS account root principals cannot use AWS Auth."
      };
    }
    if (allowedAccountIds && !splitList(allowedAccountIds).some((allowed) => allowed === accountId)) {
      return { reasonCode: "account_id_not_allowed", message: "Access denied: AWS account ID not allowed." };
    }
    if (allowedPrincipalArns) {
      const principalArn = extractPrincipalArn(arn);
      const isAllowed = splitList(allowedPrincipalArns).some((allowed) => {
        const pattern = principalArnPattern(allowed);
        return pattern.test(principalArn) || pattern.test(extractPrincipalArn(arn, true));
      });
      if (!isAllowed) {
        return {
          reasonCode: "principal_arn_not_allowed",
          message: `Access denied: AWS principal ARN not allowed. [principal-arn=${principalArn}]`,
          principalArn
        };
      }
    }
    return null;
  }

  toJSON(): TAwsAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }

  private static assertTrustBinding(settings: Partial<TAwsAuthSettings>): void {
    if (!AwsAuth.hasTrustBinding(settings))
      throw new RuleViolationError({ message: AWS_TRUST_BINDING_REQUIRED_MESSAGE });
  }
}
