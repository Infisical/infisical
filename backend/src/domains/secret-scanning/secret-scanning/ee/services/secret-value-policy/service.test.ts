import { RuleViolationError } from "@app/domains/lib/errors";

import { buildSecretValuePolicyConfiguration } from "../../models/secret-value-policy";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { SecretValuePolicyService, type TSecretValuePolicySettings } from "./service";

const PATH = "/params";

const setup = (settings: Partial<TSecretValuePolicySettings> = {}) => {
  const { scannerClient, project } = buildSecretScanning();
  const { projectId } = project;
  scannerClient.secretValues = ["hunter2"];
  const service = new SecretValuePolicyService(scannerClient, {
    isEnabled: true,
    paths: [{ projectId, secretPath: PATH }],
    entropy: 4.2,
    ...settings
  });
  const input = (secrets: Record<string, string>, ignoreValues: string[] = []) => ({
    projectId,
    secretPath: PATH,
    secrets: Object.entries(secrets).map(([secretKey, secretValue]) => ({ secretKey, secretValue })),
    ignoreValues
  });
  return { service, scannerClient, projectId, input };
};

describe("SecretValuePolicyService.assertSecretValuesAllowed", () => {
  test("should allow plain values, checking each with its key and then alone with the entropy rule", async () => {
    // Setup
    const { service, scannerClient, input } = setup();

    // Action
    await service.assertSecretValuesAllowed(input({ REGION: "eu" }));

    // Assert
    const [folder] = scannerClient.tempFolders;
    const [config] = scannerClient.writtenConfigs;
    expect(config.content).toBe(buildSecretValuePolicyConfiguration(4.2));
    expect(scannerClient.secretChecks).toEqual([
      { folder, content: "REGION=eu" },
      { folder, content: "eu", configPath: config.path }
    ]);
    expect(scannerClient.deletedTempFolders).toEqual([folder]);
  });

  test("should refuse a value that is a secret, naming its key and not its value", async () => {
    // Setup
    const { service, scannerClient, input } = setup();

    // Action
    const result = service.assertSecretValuesAllowed(input({ REGION: "eu", TOKEN: "hunter2" }));

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toMatchObject({
      name: "SecretPolicyViolation",
      message: "Secret value detected in TOKEN. Please add this instead to the designated secrets path in the project."
    });
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test.each([{ isSecretWithKey: true }, { isSecretWithKey: false }])(
    "should refuse when only one of the two checks finds a secret (with its key: $isSecretWithKey)",
    async ({ isSecretWithKey }) => {
      // Setup
      const { service, scannerClient, input } = setup();
      scannerClient.containsSecret = async ({ content }) => content.startsWith("TOKEN=") === isSecretWithKey;

      // Action
      const result = service.assertSecretValuesAllowed(input({ TOKEN: "value" }));

      // Assert
      await expect(result).rejects.toMatchObject({ name: "SecretPolicyViolation" });
    }
  );

  test("should check the secrets at the same time", async () => {
    // Setup
    const { service, scannerClient, input } = setup();
    const started: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    scannerClient.containsSecret = async ({ content }) => {
      started.push(content);
      await held;
      return false;
    };

    // Action
    const result = service.assertSecretValuesAllowed(input({ A: "1", B: "2" }));
    await vi.waitFor(() => expect(started).toEqual(["A=1", "B=2"]));
    release();

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should delete its folder only once every check has ended, even when one already refused", async () => {
    // Setup
    const { service, scannerClient, input } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const checked: string[] = [];
    scannerClient.containsSecret = async ({ content }) => {
      checked.push(content);
      if (content === "SLOW=eu") await held;
      return content === "TOKEN=hunter2";
    };

    // Action
    const result = service.assertSecretValuesAllowed(input({ TOKEN: "hunter2", SLOW: "eu" }));
    const refusal = expect(result).rejects.toMatchObject({ name: "SecretPolicyViolation" });
    await vi.waitFor(() => expect(checked).toContain("SLOW=eu"));
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    const deletedWhileChecking = [...scannerClient.deletedTempFolders];
    release();
    await refusal;

    // Assert
    expect(deletedWhileChecking).toEqual([]);
    expect(checked).toContain("eu");
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test.each([
    { name: "the policy is off", settings: { isEnabled: false }, change: {} },
    { name: "no path is set", settings: { paths: undefined }, change: {} },
    { name: "the folder isn't covered", settings: {}, change: { secretPath: "/other" } },
    { name: "the path is another project's", settings: {}, change: { projectId: "another-project" } }
  ])("should scan nothing when $name", async ({ settings, change }) => {
    // Setup
    const { service, scannerClient, input } = setup(settings);

    // Action
    await service.assertSecretValuesAllowed({ ...input({ TOKEN: "hunter2" }), ...change });

    // Assert
    expect(scannerClient.tempFolders).toEqual([]);
    expect(scannerClient.secretChecks).toEqual([]);
  });

  test("should let an ignored value through without scanning it", async () => {
    // Setup
    const { service, scannerClient, input } = setup();

    // Action
    await service.assertSecretValuesAllowed(input({ TOKEN: "hunter2" }, ["hunter2"]));

    // Assert
    expect(scannerClient.secretChecks).toEqual([]);
  });

  test("should scan an empty value like any other", async () => {
    // Setup
    const { service, scannerClient, input } = setup();

    // Action
    await service.assertSecretValuesAllowed(input({ EMPTY: "" }));

    // Assert
    expect(scannerClient.secretChecks.map(({ content }) => content)).toEqual(["EMPTY=", ""]);
  });

  test("should scan nothing and delete its folder when there are no secrets", async () => {
    // Setup
    const { service, scannerClient, input } = setup();

    // Action
    await service.assertSecretValuesAllowed(input({}));

    // Assert
    expect(scannerClient.secretChecks).toEqual([]);
    expect(scannerClient.tempFolders).toHaveLength(1);
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test("should fail and delete its folder when the config can't be written", async () => {
    // Setup
    const { service, scannerClient, input } = setup();
    scannerClient.failures.writeConfig = new Error("disk full");

    // Action
    const result = service.assertSecretValuesAllowed(input({ REGION: "eu" }));

    // Assert
    await expect(result).rejects.toThrow("disk full");
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test("should fail with the scanner client's error rather than as a violation", async () => {
    // Setup
    const { service, scannerClient, input } = setup();
    scannerClient.containsSecret = async () => {
      throw new Error("disk full");
    };

    // Action
    const result = service.assertSecretValuesAllowed(input({ REGION: "eu" }));

    // Assert
    await expect(result).rejects.toThrow("disk full");
    await expect(result).rejects.not.toBeInstanceOf(RuleViolationError);
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test.each([{ value: "eu" }, { value: "hunter2" }])(
    "should fail when its folder can't be deleted, whatever it found ($value)",
    async ({ value }) => {
      // Setup
      const { service, scannerClient, input } = setup();
      scannerClient.failures.deleteTempFolder = new Error("folder is busy");

      // Action
      const result = service.assertSecretValuesAllowed(input({ TOKEN: value }));

      // Assert
      await expect(result).rejects.toThrow("folder is busy");
    }
  );
});
