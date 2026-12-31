import type { TActorContext } from "@app/domains/lib/actor-context";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/testing/fake-audit-log-recorder-service";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  SecretScanningDataSource,
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import {
  ScanAuditRecorder,
  toFindingReopenedAuditEvent,
  toFindingSkippedAuditEvent,
  toScanClosedAuditEvent
} from "./scan-audit";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const resource = { id: "resource-1", name: "acme/api" };
const reopenedEvent = toFindingReopenedAuditEvent({ id: "finding-1", rule: "rule" }, resource);

const setup = (project: { orgId: string } | null = { orgId: "org-1" }) => {
  const recorder = new FakeAuditLogRecorderService();
  const findIncludingDeleted = vi.fn(async () => project);
  const service = new ScanAuditRecorder(
    { findIncludingDeleted } as unknown as ConstructorParameters<typeof ScanAuditRecorder>[0],
    recorder,
    async ({ orgId }) => ({ org: { id: orgId } }) as TActorContext
  );
  return { service, recorder, findIncludingDeleted };
};

describe("toScanClosedAuditEvent", () => {
  const input = {
    dataSource: { id: "ds-1", name: "source", type: SecretScanningDataSource.GitHub },
    resource,
    scan: { id: "scan-1", type: SecretScanningScanType.Historical }
  };

  test("should say how many secrets a completed scan found, zero included", () => {
    expect(
      toScanClosedAuditEvent({ ...input, status: SecretScanningScanStatus.Completed, secretCount: 0 })
    ).toMatchObject({
      type: EventType.SECRET_SCANNING_DATA_SOURCE_SCAN,
      metadata: { scanStatus: SecretScanningScanStatus.Completed, numberOfSecretsDetected: 0 }
    });
  });

  test("should leave the count out when the scan failed", () => {
    expect(
      "numberOfSecretsDetected" in
        (toScanClosedAuditEvent({ ...input, status: SecretScanningScanStatus.Failed }).metadata as object)
    ).toBe(false);
  });
});

describe("toFindingSkippedAuditEvent", () => {
  test("should list every resource the finding is in", () => {
    expect(
      toFindingSkippedAuditEvent({
        finding: { id: "finding-1", rule: "rule" },
        resource,
        findingResources: [resource, { id: "resource-2", name: "acme/web" }],
        status: SecretScanningFindingStatus.Ignore,
        triageComment: "comment"
      }).metadata
    ).toMatchObject({
      resourceId: "resource-1",
      resources: [resource, { id: "resource-2", name: "acme/web" }],
      status: SecretScanningFindingStatus.Ignore,
      triageComment: "comment"
    });
  });
});

describe("ScanAuditRecorder.record", () => {
  test("should record each event as the platform in the project's org", async () => {
    // Setup
    const { service, recorder } = setup();

    // Action
    await service.record("project-1", [reopenedEvent, reopenedEvent]);

    // Assert
    expect(recorder.recorded).toHaveLength(2);
    expect(recorder.recorded[0]).toEqual({
      orgId: "org-1",
      input: { projectId: "project-1", actor: { type: ActorType.PLATFORM, metadata: {} }, event: reopenedEvent }
    });
  });

  test("should do nothing when there is nothing to record", async () => {
    // Setup
    const { service, findIncludingDeleted } = setup();

    // Action
    await service.record("project-1", []);

    // Assert
    expect(findIncludingDeleted).not.toHaveBeenCalled();
  });

  test("should not throw when the project is gone or can't be read", async () => {
    // Setup
    const gone = setup(null);
    const failing = setup();
    failing.findIncludingDeleted.mockRejectedValueOnce(new Error("down"));

    // Action
    await gone.service.record("project-1", [reopenedEvent]);
    await failing.service.record("project-1", [reopenedEvent]);

    // Assert
    expect(gone.recorder.recorded).toEqual([]);
    expect(failing.recorder.recorded).toEqual([]);
  });
});
