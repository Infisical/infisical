import { describe, expect, test } from "vitest";

import { awsAuthFactory, tokenAuthFactory, universalAuthFactory } from "../testing/auth-method-factories";
import {
  aliCloudAuthFactory,
  ociAuthFactory,
  azureAuthFactory,
  gcpAuthFactory
} from "../testing/cloud-auth-method-factories";
import {
  jwtAuthFactory,
  kubernetesAuthFactory,
  oidcAuthFactory,
  spiffeAuthFactory
} from "../testing/federated-auth-method-factories";
import { ldapAuthFactory } from "../testing/ldap-auth-factory";
import { tlsCertAuthFactory } from "../testing/tls-cert-auth-factory";
import { AccessTokenPolicy } from "./access-token-policy";
import { TAuthMethodConfig } from "./auth-method-config";

const IDENTITY_ID = "00000000-0000-4000-8000-000000000001";

const policyWithTtl = (accessTokenTTL: number) =>
  AccessTokenPolicy.create({
    accessTokenTTL,
    accessTokenMaxTTL: 7200,
    accessTokenNumUsesLimit: 3,
    accessTokenPeriod: 0,
    accessTokenTrustedIps: []
  });

type TCase = {
  name: string;
  // A new config, and an edit of it that supplies none of the method's optional settings.
  run: (policy: AccessTokenPolicy) => TAuthMethodConfig;
  // Settings every edit of the method sends, as its service passes them.
  alwaysSupplied: string[];
};

const caseOf = <TModel extends TAuthMethodConfig>(
  name: string,
  factory: { create: (identityId: string, policy: AccessTokenPolicy) => TModel },
  updatePolicyOnly: (config: TModel, policy: AccessTokenPolicy) => void,
  alwaysSupplied: string[] = []
): TCase => ({
  name,
  run: (policy) => {
    const config = factory.create(IDENTITY_ID, policyWithTtl(3600));
    updatePolicyOnly(config, policy);
    return config;
  },
  alwaysSupplied
});

const CASES: TCase[] = [
  caseOf("AWS", awsAuthFactory, (config, policy) => config.update({}, policy)),
  caseOf("Token", tokenAuthFactory, (config, policy) => config.update(policy)),
  caseOf("Universal", universalAuthFactory, (config, policy) => config.update({ lockout: {} }, policy)),
  caseOf("GCP", gcpAuthFactory, (config, policy) => config.update({}, policy)),
  caseOf("Azure", azureAuthFactory, (config, policy) => config.update({}, policy)),
  caseOf(
    "AliCloud",
    aliCloudAuthFactory,
    (config, policy) => config.update({ allowedArns: config.toJSON().allowedArns }, policy),
    ["allowedArns"]
  ),
  caseOf(
    "OCI",
    ociAuthFactory,
    (config, policy) => {
      const { tenancyOcid, allowedUsernames } = config.toJSON();
      config.update({ tenancyOcid, allowedUsernames }, policy);
    },
    ["tenancyOcid", "allowedUsernames"]
  ),
  caseOf("JWT", jwtAuthFactory, (config, policy) => config.update({}, policy)),
  caseOf("Kubernetes", kubernetesAuthFactory, (config, policy) => config.update({}, policy)),
  caseOf("OIDC", oidcAuthFactory, (config, policy) => config.update({}, policy)),
  caseOf("SPIFFE", spiffeAuthFactory, (config, policy) => {
    config.update({}, policy);
  }),
  caseOf("TLS certificate", tlsCertAuthFactory, (config, policy) => {
    config.update({}, policy);
  }),
  caseOf("LDAP", ldapAuthFactory, (config, policy) => config.update({ templateId: null, lockout: {} }, policy), [
    "templateId"
  ])
];

describe("Auth method config changes", () => {
  test.each(CASES)("$name: should set only the policy column the edit moved", ({ run, alwaysSupplied }) => {
    // Action
    const config = run(policyWithTtl(60));

    // Assert
    expect(Object.keys(config.changes()).sort()).toEqual(["accessTokenTTL", ...alwaysSupplied].sort());
    expect(config.changes()).toMatchObject({ accessTokenTTL: 60 });
  });

  test.each(CASES)("$name: should set nothing for an edit that moves nothing", ({ run, alwaysSupplied }) => {
    // Action
    const config = run(policyWithTtl(3600));

    // Assert
    expect(Object.keys(config.changes()).sort()).toEqual([...alwaysSupplied].sort());
  });
});
