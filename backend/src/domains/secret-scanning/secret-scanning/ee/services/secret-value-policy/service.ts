import {
  buildSecretValuePolicyConfiguration,
  isPathUnderSecretValuePolicy,
  secretValueRefused,
  type TSecretValuePolicyPath
} from "../../models/secret-value-policy";
import type { TScannerClient } from "../dependencies";

// The operator's PARAMS_FOLDER_SECRET_DETECTION_* settings.
export type TSecretValuePolicySettings = {
  isEnabled: boolean;
  paths?: TSecretValuePolicyPath[];
  entropy: number;
};

export type TAssertSecretValuesAllowedInput = {
  projectId: string;
  secretPath: string;
  secrets: { secretKey: string; secretValue: string }[];
  // Values the project lets through.
  ignoreValues: string[];
};

export type TSecretValuePolicyService = {
  // Throws RuleViolationError named SecretPolicyViolation when the folder is for parameters and a value looks like a
  // secret. No permission check: the caller is saving the secrets and already checked.
  assertSecretValuesAllowed(input: TAssertSecretValuesAllowedInput): Promise<void>;
};

export class SecretValuePolicyService implements TSecretValuePolicyService {
  constructor(
    private readonly scannerClient: Pick<
      TScannerClient,
      "createTempFolder" | "writeConfig" | "containsSecret" | "deleteTempFolder"
    >,
    private readonly settings: TSecretValuePolicySettings
  ) {}

  async assertSecretValuesAllowed({
    projectId,
    secretPath,
    secrets,
    ignoreValues
  }: TAssertSecretValuesAllowedInput): Promise<void> {
    if (!this.settings.isEnabled) return;
    if (!isPathUnderSecretValuePolicy(this.settings.paths, { projectId, secretPath })) return;

    const folder = await this.scannerClient.createTempFolder();
    try {
      const { path: configPath } = await this.scannerClient.writeConfig({
        folder,
        content: buildSecretValuePolicyConfiguration(this.settings.entropy)
      });

      const checks = secrets
        .filter(({ secretValue }) => !ignoreValues.includes(secretValue))
        .map(async ({ secretKey, secretValue }) => {
          // The default rules need the key beside the value; the entropy rule is for the value alone.
          const isSecret =
            (await this.scannerClient.containsSecret({ folder, content: `${secretKey}=${secretValue}` })) ||
            (await this.scannerClient.containsSecret({ folder, content: secretValue, configPath }));

          if (isSecret) throw secretValueRefused(secretKey);
        });

      // Every check ends before the folder goes: one still writing would make the delete fail and leave its value on disk.
      await Promise.allSettled(checks);
      await Promise.all(checks);
    } finally {
      await this.scannerClient.deleteTempFolder(folder);
    }
  }
}
