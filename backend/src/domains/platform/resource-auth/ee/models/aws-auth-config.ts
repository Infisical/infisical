import RE2 from "re2";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { extractPrincipalArn } from "@app/lib/credential-checks/aws";

import { LoginFailureReason } from "./auth-method";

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
  readonly id?: string;

  readonly allowedPrincipalArns: string;

  readonly allowedAccountIds: string;

  readonly createdAt?: Date;

  readonly updatedAt?: Date;

  constructor(record: TAwsAuthConfigRecord) {
    this.id = record.id;
    this.allowedPrincipalArns = record.allowedPrincipalArns;
    this.allowedAccountIds = record.allowedAccountIds;
    this.createdAt = record.createdAt;
    this.updatedAt = record.updatedAt;
  }

  // A config with no allowlist must never authenticate: the route schema requires one, but a binding can be built
  // elsewhere, and an unrestricted config would let any AWS caller in.
  assertCallerAllowed({ account, arn }: { account: string; arn: string }, errorContext: Record<string, unknown>): void {
    if (!this.allowedAccountIds?.trim() && !this.allowedPrincipalArns?.trim()) {
      throw new AuthenticationRefusedError({
        message: "Access denied: AWS auth method has no allowlist configured.",
        details: { reasonCode: LoginFailureReason.NoAllowlistConfigured, ...errorContext }
      });
    }

    if (this.allowedAccountIds) {
      const isAccountAllowed = splitCsv(this.allowedAccountIds).some((accountId) => accountId === account);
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

    if (this.allowedPrincipalArns) {
      const formattedArn = extractPrincipalArn(arn);
      const isArnAllowed = splitCsv(this.allowedPrincipalArns).some((principalArn) => {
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
      id: this.id,
      allowedPrincipalArns: this.allowedPrincipalArns,
      allowedAccountIds: this.allowedAccountIds,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
