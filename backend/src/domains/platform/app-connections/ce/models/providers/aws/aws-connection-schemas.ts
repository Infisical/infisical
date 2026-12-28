import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { AwsConnectionMethod } from "./aws-connection-enums";

// AWS-owned DNS suffixes permitted as STS endpoints. Covers all supported AWS partitions:
// commercial + FIPS + GovCloud + VPC PrivateLink all live under .amazonaws.com (GovCloud and
// FIPS differ only by region label / sts-fips prefix, not by domain suffix); China lives under
// .amazonaws.com.cn. The leading dot enforces the suffix as a real DNS boundary so a hostname
// like "amazonaws.com.attacker.com" cannot bypass the check.
const AWS_STS_ALLOWED_HOST_SUFFIXES = [".amazonaws.com", ".amazonaws.com.cn"] as const;

export const isAwsStsHostnameAllowed = (stsEndpoint: string): boolean => {
  try {
    const { hostname } = new URL(stsEndpoint);
    return AWS_STS_ALLOWED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
  } catch {
    return false;
  }
};

export const AwsConnectionAssumeRoleCredentialsSchema = z.object({
  roleArn: z.string().trim().min(1, "Role ARN required"),
  stsEndpoint: z
    .string()
    .trim()
    .url("STS endpoint must be a valid URL")
    .startsWith("https://", "STS endpoint must use HTTPS")
    .refine(
      isAwsStsHostnameAllowed,
      "STS endpoint hostname must be an AWS-owned domain (e.g. .amazonaws.com or .amazonaws.com.cn). Custom or third-party hosts are not permitted."
    )
    .optional()
    .describe(AppConnections.CREATE(AppConnectionProvider.AWS).stsEndpoint)
});

export const AwsConnectionAccessTokenCredentialsSchema = z.object({
  accessKeyId: z.string().trim().min(1, "Access Key ID required"),
  secretAccessKey: z.string().trim().min(1, "Secret Access Key required")
});

export const BaseAwsConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.AWS) });

export const AwsConnectionSchema = z.intersection(
  BaseAwsConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(AwsConnectionMethod.AssumeRole),
      credentials: AwsConnectionAssumeRoleCredentialsSchema
    }),
    z.object({
      method: z.literal(AwsConnectionMethod.AccessKey),
      credentials: AwsConnectionAccessTokenCredentialsSchema
    })
  ])
);

export const ValidateAwsConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(AwsConnectionMethod.AssumeRole).describe(AppConnections.CREATE(AppConnectionProvider.AWS).method),
    credentials: AwsConnectionAssumeRoleCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AWS).credentials
    )
  }),
  z.object({
    method: z.literal(AwsConnectionMethod.AccessKey).describe(AppConnections.CREATE(AppConnectionProvider.AWS).method),
    credentials: AwsConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AWS).credentials
    )
  })
]);
