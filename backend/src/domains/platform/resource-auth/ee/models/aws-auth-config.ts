import RE2 from "re2";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { extractPrincipalArn, isAwsRootPrincipalArn } from "@app/lib/credential-checks/aws";

import { LoginFailureReason } from "../../ce/models/auth-method";

export type TAwsAuthConfigRecord = {
  id?: string;
  allowedPrincipalArns: string;
  allowedAccountIds: string;
  createdAt?: Date;
  updatedAt?: Date;
};

const splitCsv = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

// Who may enroll a resource over AWS: the account ids and principal ARN patterns the caller's STS identity must match.
export class AwsAuthConfig {
  private constructor(
    private readonly idValue: string | undefined,
    private readonly allowedPrincipalArnsValue: string,
    private readonly allowedAccountIdsValue: string,
    private readonly createdAtValue: Date | undefined,
    private readonly updatedAtValue: Date | undefined
  ) {}

  // Empty allowlists are accepted here on purpose: assertCallerAllowed refuses them at login with a reason the
  // operator can act on.
  static create(record: TAwsAuthConfigRecord): AwsAuthConfig {
    return AwsAuthConfig.restore(record);
  }

  static restore({
    id,
    allowedPrincipalArns,
    allowedAccountIds,
    createdAt,
    updatedAt
  }: TAwsAuthConfigRecord): AwsAuthConfig {
    return new AwsAuthConfig(id, allowedPrincipalArns, allowedAccountIds, createdAt, updatedAt);
  }

  get id(): string | undefined {
    return this.idValue;
  }

  get allowedPrincipalArns(): string {
    return this.allowedPrincipalArnsValue;
  }

  get allowedAccountIds(): string {
    return this.allowedAccountIdsValue;
  }

  get createdAt(): Date | undefined {
    return this.createdAtValue;
  }

  get updatedAt(): Date | undefined {
    return this.updatedAtValue;
  }

  // A config with no allowlist must never authenticate: the route schema requires one, but a binding can be built
  // elsewhere, and an unrestricted config would let any AWS caller in.
  assertCallerAllowed({ account, arn }: { account: string; arn: string }, errorContext: Record<string, unknown>): void {
    if (!this.allowedAccountIdsValue?.trim() && !this.allowedPrincipalArnsValue?.trim()) {
      throw new AuthenticationRefusedError({
        message: "Access denied: AWS auth method has no allowlist configured.",
        details: { reasonCode: LoginFailureReason.NoAllowlistConfigured, ...errorContext }
      });
    }

    // A root ARN has no type/name part for the principal check below to parse, and root credentials should not be
    // used by workloads.
    if (isAwsRootPrincipalArn(arn)) {
      throw new AuthenticationRefusedError({
        message: "Access denied: AWS account root principals cannot use AWS Auth.",
        details: { reasonCode: LoginFailureReason.AwsRootPrincipalNotSupported, accountId: account, ...errorContext }
      });
    }

    if (this.allowedAccountIdsValue) {
      const isAccountAllowed = splitCsv(this.allowedAccountIdsValue).some((accountId) => accountId === account);
      if (!isAccountAllowed) {
        throw new AuthenticationRefusedError({
          message: "Access denied: AWS account ID not allowed.",
          details: {
            reasonCode: LoginFailureReason.AwsAccountIdNotAllowed,
            accountId: account,
            principalArn: arn,
            ...errorContext
          }
        });
      }
    }

    if (this.allowedPrincipalArnsValue) {
      const formattedArn = extractPrincipalArn(arn);
      const isArnAllowed = splitCsv(this.allowedPrincipalArnsValue).some((principalArn) => {
        const regex = new RE2(`^${principalArn.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
        return regex.test(formattedArn) || regex.test(extractPrincipalArn(arn, true));
      });

      if (!isArnAllowed) {
        throw new AuthenticationRefusedError({
          message: `Access denied: AWS principal ARN not allowed. [principal-arn=${formattedArn}]`,
          details: {
            reasonCode: LoginFailureReason.AwsPrincipalArnNotAllowed,
            accountId: account,
            principalArn: formattedArn,
            ...errorContext
          }
        });
      }
    }
  }

  toJSON(): TAwsAuthConfigRecord {
    return {
      id: this.idValue,
      allowedPrincipalArns: this.allowedPrincipalArnsValue,
      allowedAccountIds: this.allowedAccountIdsValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
