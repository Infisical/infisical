import { AssumeRoleCommand, Credentials, STSClient, STSClientConfig } from "@aws-sdk/client-sts";
import { Signer } from "@aws-sdk/rds-signer";
import axios from "axios";
import RE2 from "re2";

import { CustomAWSHasher } from "@app/lib/aws/hashing";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, InternalServerError } from "@app/lib/errors";
import { alphaNumericNanoId } from "@app/lib/nanoid";

export const AWS_STS_MIN_DURATION_SECONDS = 900;

export const AWS_STS_ROLE_CHAINING_MAX_DURATION_SECONDS = 3600;

const AWS_STS_DEFAULT_REGION = "us-east-1";

const createStsClient = (): STSClient => {
  const appCfg = getConfig();

  const config: STSClientConfig = {
    region: AWS_STS_DEFAULT_REGION,
    useFipsEndpoint: crypto.isFipsModeEnabled(),
    sha256: CustomAWSHasher
  };

  if (appCfg.PAM_AWS_ACCESS_KEY_ID && appCfg.PAM_AWS_SECRET_ACCESS_KEY) {
    config.credentials = {
      accessKeyId: appCfg.PAM_AWS_ACCESS_KEY_ID,
      secretAccessKey: appCfg.PAM_AWS_SECRET_ACCESS_KEY
    };
  }

  return new STSClient(config);
};

// Infisical assumes the account's role directly (single hop). The role's trust policy must allow
// Infisical's AWS account with the org's Infisical ID as the External ID (confused-deputy guard).
const assumeRole = async ({
  roleArn,
  externalId,
  roleSessionName,
  sessionDuration = AWS_STS_MIN_DURATION_SECONDS,
  attribution
}: {
  roleArn: string;
  externalId: string;
  roleSessionName: string;
  sessionDuration?: number;
  attribution?: TAwsSessionAttribution;
}): Promise<Credentials> => {
  const stsClient = createStsClient();

  let result;
  try {
    result = await stsClient.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: roleSessionName,
        DurationSeconds: sessionDuration,
        ExternalId: externalId,
        SourceIdentity: attribution?.sourceIdentity,
        Tags: attribution?.tags
      })
    );
  } catch (err) {
    // STS reports a missing sts:SetSourceIdentity or sts:TagSession as a refusal of sts:AssumeRole
    if (attribution && (err as { name?: string })?.name === "AccessDenied") {
      throw new BadRequestError({
        message: `${(err as Error).message}. This account identifies the person in AWS, so the role's trust policy must also allow the sts:SetSourceIdentity and sts:TagSession actions.`,
        error: err
      });
    }
    throw err;
  }

  if (!result.Credentials) {
    throw new BadRequestError({
      message:
        "Failed to assume role - verify the role's trust policy allows Infisical using your Infisical Organization ID as the External ID"
    });
  }

  return result.Credentials;
};

// STS requires roleSessionName to be 2-64 chars; pad short names with random characters so the actor's
// name stays recognizable in CloudTrail (1-char identity name, user with no email and empty names)
export const toAwsRoleSessionName = (federatedUsername: string): string => {
  const roleSessionName = federatedUsername.replace(new RE2(/[^\w+=,.@-]/g), "_").substring(0, 64);
  return roleSessionName.length < 2 ? `${roleSessionName}${alphaNumericNanoId(8)}` : roleSessionName;
};

export type TAwsSessionAttribution = {
  sourceIdentity: string;
  tags: { Key: string; Value: string }[];
};

export enum AwsSessionTag {
  SessionId = "InfisicalSessionId",
  ActorType = "InfisicalActorType",
  ActorId = "InfisicalActorId"
}

export const isAwsSessionAttributionEnabled = (connectionDetails: Record<string, unknown>) =>
  connectionDetails.sessionAttribution === true;

// The source identity is on every CloudTrail event of the session and of any role assumed from it; the
// tags are on the AssumeRole event and readable in IAM conditions as aws:PrincipalTag
export const buildAwsSessionAttribution = ({
  federatedUsername,
  sessionId,
  actorType,
  actorId
}: {
  federatedUsername: string;
  sessionId: string;
  actorType: "user" | "identity";
  actorId: string;
}): TAwsSessionAttribution => ({
  sourceIdentity: toAwsRoleSessionName(federatedUsername),
  tags: [
    { Key: AwsSessionTag.SessionId, Value: sessionId },
    { Key: AwsSessionTag.ActorType, Value: actorType },
    { Key: AwsSessionTag.ActorId, Value: actorId }
  ]
});

export type TAwsIamSessionCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: Date;
};

export const generateAwsIamSessionCredentials = async ({
  roleArn,
  externalId,
  roleSessionName,
  sessionDuration,
  attribution
}: {
  roleArn: string;
  externalId: string;
  roleSessionName: string;
  sessionDuration: number;
  attribution?: TAwsSessionAttribution;
}): Promise<TAwsIamSessionCredentials> => {
  const credentials = await assumeRole({
    roleArn,
    externalId,
    roleSessionName,
    sessionDuration,
    attribution
  });

  const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = credentials;

  if (!AccessKeyId || !SecretAccessKey || !SessionToken) {
    throw new InternalServerError({
      message: "AWS STS returned credentials missing required fields"
    });
  }

  return {
    accessKeyId: AccessKeyId,
    secretAccessKey: SecretAccessKey,
    sessionToken: SessionToken,
    expiresAt: Expiration ?? new Date(Date.now() + sessionDuration * 1000)
  };
};

// An RDS or Aurora IAM login takes a signed token as its password, valid for 15 minutes and only for
// the endpoint and user it was signed for
export const generateRdsAuthToken = async ({
  roleArn,
  externalId,
  roleSessionName,
  region,
  host,
  port,
  username
}: {
  roleArn: string;
  externalId: string;
  roleSessionName: string;
  region: string;
  host: string;
  port: number;
  username: string;
}): Promise<string> => {
  const credentials = await generateAwsIamSessionCredentials({
    roleArn,
    externalId,
    roleSessionName,
    sessionDuration: AWS_STS_MIN_DURATION_SECONDS
  });

  return new Signer({
    hostname: host,
    port,
    region,
    username,
    credentials,
    sha256: CustomAWSHasher
  }).getAuthToken();
};

export const exchangeCredentialsForConsoleUrl = async (
  credentials: Pick<TAwsIamSessionCredentials, "accessKeyId" | "secretAccessKey" | "sessionToken">
): Promise<string> => {
  const sessionJson = JSON.stringify({
    sessionId: credentials.accessKeyId,
    sessionKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken
  });

  const federationEndpoint = "https://signin.aws.amazon.com/federation";
  const signinTokenUrl = `${federationEndpoint}?Action=getSigninToken&Session=${encodeURIComponent(sessionJson)}`;

  const tokenResponse = await axios.get<{ SigninToken?: string }>(signinTokenUrl, { timeout: 10000 });

  if (!tokenResponse.data.SigninToken) {
    throw new InternalServerError({
      message: `AWS federation endpoint did not return a SigninToken: ${JSON.stringify(tokenResponse.data).substring(0, 200)}`
    });
  }

  const consoleDestination = `https://console.aws.amazon.com/`;
  return `${federationEndpoint}?Action=login&SigninToken=${encodeURIComponent(tokenResponse.data.SigninToken)}&Destination=${encodeURIComponent(consoleDestination)}`;
};

export const extractAwsAccountIdFromArn = (arn: string): string | null => {
  const parts = arn.split(":");
  return parts.length >= 5 ? parts[4] : null;
};
