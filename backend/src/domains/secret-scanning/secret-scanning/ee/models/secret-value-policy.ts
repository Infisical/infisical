import picomatch from "picomatch";

import { RuleViolationError } from "@app/domains/lib/errors";

export type TSecretValuePolicyPath = { projectId: string; secretPath: string };

// Whether plain secret values are refused under a folder, because the operator set aside another path for them.
export const isPathUnderSecretValuePolicy = (
  policyPaths: TSecretValuePolicyPath[] | undefined,
  { projectId, secretPath }: { projectId: string; secretPath: string }
): boolean =>
  Boolean(
    policyPaths?.some(
      (policy) =>
        policy.projectId === projectId && picomatch.isMatch(secretPath, policy.secretPath, { strictSlashes: false })
    )
  );

export const buildSecretValuePolicyConfiguration = (entropy: number): string => `
# Extend default configuration to preserve existing rules
[extend]
useDefault = true

# Add custom high-entropy rule
[[rules]]
id = "high-entropy"
description = "Will scan for high entropy secrets"
regex = '''.*'''
entropy = ${entropy}
keywords = []
`;

export const secretValueRefused = (secretKey: string): RuleViolationError =>
  new RuleViolationError({
    message: `Secret value detected in ${secretKey}. Please add this instead to the designated secrets path in the project.`,
    name: "SecretPolicyViolation"
  });
