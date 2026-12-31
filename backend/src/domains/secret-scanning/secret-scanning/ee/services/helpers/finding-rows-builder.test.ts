import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";

import { SecretScanningFindingSeverity } from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { FindingRowsBuilder } from "./finding-rows-builder";

const matchOf = (secretValue: string) => ({
  fingerprint: `commit:file:${secretValue}:1:1`,
  rule: "generic-api-key",
  severity: SecretScanningFindingSeverity.High,
  details: { file: "file" },
  secretValue
});

describe("FindingRowsBuilder.forProject", () => {
  test("should replace each value with its blind index in the org, and an empty one with null", async () => {
    // Setup
    const { projectsService, kmsDataKeyService, project } = buildSecretScanning();
    const builder = new FindingRowsBuilder(projectsService, kmsDataKeyService);
    const orgCipher = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: project.orgId
    });

    // Action
    const toFindingRows = await builder.forProject(project.projectId);
    const rows = await toFindingRows([matchOf("s3cret"), matchOf("")]);

    // Assert
    const { secretValue, ...match } = matchOf("s3cret");
    expect(rows).toEqual([
      { ...match, secretFindingBlindIndex: await orgCipher.generateSecretBlindIndex(Buffer.from(secretValue)) },
      expect.objectContaining({ secretFindingBlindIndex: null })
    ]);
    expect(rows[0]).not.toHaveProperty("secretValue");
  });

  test("should refuse a project that was deleted", async () => {
    // Setup
    const { projectsService, kmsDataKeyService, project } = buildSecretScanning();
    projectsService.rows.delete(project.projectId);

    // Action
    const result = new FindingRowsBuilder(projectsService, kmsDataKeyService).forProject(project.projectId);

    // Assert
    await expect(result).rejects.toThrow("The project this data source belongs to was deleted.");
  });
});
