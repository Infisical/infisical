import {
  ScanFailedPayloadSchema,
  SecretsDetectedPayloadSchema,
  toScanFailedEvent,
  toSecretsDetectedEvent
} from "./scan-events";

const scope = { orgId: "org-1", projectId: "project-1", dataSourceId: "ds-1", scanId: "scan-1" };
const scopeData = {
  orgId: "org-1",
  projectId: "project-1",
  resourceType: "secret-scanning.data-source",
  resourceId: "ds-1",
  targetIds: ["scan-1"]
};

describe("toSecretsDetectedEvent", () => {
  test("should name the data source as its resource and the scan as its target", () => {
    // Action
    const event = toSecretsDetectedEvent({ ...scope, unresolvedFindings: 2 });

    // Assert
    expect(event).toMatchObject({
      type: "secret-scanning.data-source.secrets-detected",
      data: { ...scopeData, unresolvedFindings: 2 }
    });
    expect(SecretsDetectedPayloadSchema.safeParse(event.data).success).toBe(true);
  });
});

describe("toScanFailedEvent", () => {
  test("should carry what went wrong", () => {
    // Action
    const event = toScanFailedEvent({ ...scope, errorMessage: "boom" });

    // Assert
    expect(event).toMatchObject({
      type: "secret-scanning.data-source.scan-failed",
      data: { ...scopeData, errorMessage: "boom" }
    });
    expect(ScanFailedPayloadSchema.safeParse(event.data).success).toBe(true);
  });
});
