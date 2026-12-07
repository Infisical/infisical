import { AwsAuth } from "../models/aws-auth";
import { TLockoutPolicyRecord } from "../models/lockout-policy";
import { TokenAuth } from "../models/token-auth";
import { UniversalAuth } from "../models/universal-auth";
import { TAuthMethodModelFactory } from "./auth-method-store-contract";

export const LOCKOUT_DEFAULTS: TLockoutPolicyRecord = {
  lockoutEnabled: true,
  lockoutThreshold: 3,
  lockoutDurationSeconds: 300,
  lockoutCounterResetSeconds: 30
};

export const awsAuthFactory: TAuthMethodModelFactory<AwsAuth> = {
  create: (identityId, policy) =>
    AwsAuth.create({
      identityId,
      policy,
      stsEndpoint: "https://sts.amazonaws.com/",
      allowedPrincipalArns: "",
      allowedAccountIds: "123456789012"
    }),
  change: (awsAuth, policy) => awsAuth.update({ allowedPrincipalArns: "arn:aws:iam::123456789012:role/*" }, policy)
};

export const tokenAuthFactory: TAuthMethodModelFactory<TokenAuth> = {
  create: (identityId, policy) => TokenAuth.create({ identityId, policy }),
  change: (tokenAuth, policy) => tokenAuth.update(policy)
};

export const universalAuthFactory: TAuthMethodModelFactory<UniversalAuth> = {
  create: (identityId, policy) =>
    UniversalAuth.create({ identityId, policy, clientSecretTrustedIps: [], lockout: LOCKOUT_DEFAULTS }),
  change: (universalAuth, policy) =>
    universalAuth.update({ lockout: { lockoutEnabled: false, lockoutThreshold: 5 } }, policy)
};
