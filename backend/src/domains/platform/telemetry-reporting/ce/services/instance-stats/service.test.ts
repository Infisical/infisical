import { describe, expect, test, vi } from "vitest";

import { ReadFrom } from "@app/domains/lib/data-access";
import { TelemetryEventType } from "@app/domains/lib/telemetry";

import { buildTelemetryReporting } from "../../testing/build-telemetry-reporting";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const secretPulled = {
  event: TelemetryEventType.SecretPulled as const,
  distinctId: "user-1",
  properties: { numberOfSecrets: 3, environment: "prod", projectId: "project-1", secretPath: "/" }
};

describe("InstanceStatsService.report", () => {
  test("should send each org with its counts, zero for an org with none", async () => {
    // Setup
    const { module, clients, organizationsService, instanceCounts } = buildTelemetryReporting({
      config: { infisicalVersion: "v1.2.3" }
    });
    organizationsService.orgNames = [
      { id: "org-1", name: "Acme", rootOrgId: null },
      { id: "org-2", name: "Empty", rootOrgId: null }
    ];
    instanceCounts.accessControl.counts.acceptedUsersByOrg = [{ orgId: "org-1", users: 4 }];
    instanceCounts.projects.counts.projectsByOrg = [{ orgId: "org-1", projects: 2 }];

    // Action
    await module.instanceStatsService.report();

    // Assert
    const [{ event, properties }] = clients.immediate.captured;
    expect(event).toBe(TelemetryEventType.TelemetryInstanceStats);
    expect(properties).toMatchObject({
      organizations: 2,
      organizationNames: ["Acme", "Empty"],
      organizationBreakdown: [
        { orgId: "org-1", name: "Acme", users: 4, projects: 2 },
        { orgId: "org-2", name: "Empty", users: 0, projects: 0 }
      ],
      infisicalVersion: "v1.2.3"
    });
    expect(properties).not.toHaveProperty("acceptedUsersByOrg");
    expect(properties).not.toHaveProperty("projectsByOrg");
  });

  test("should report secret activity since the last report", async () => {
    // Setup
    const { module, core, clients } = buildTelemetryReporting();
    await core.telemetryService.record(secretPulled);

    // Action
    await module.instanceStatsService.report();
    await module.instanceStatsService.report();

    // Assert
    expect(clients.immediate.captured.map(({ properties }) => properties)).toEqual([
      expect.objectContaining({ numberOfSecretProcessed: 3, numberOfSecretOperationsMade: 1 }),
      expect.objectContaining({ numberOfSecretProcessed: 0, numberOfSecretOperationsMade: 0 })
    ]);
  });

  test("should read every count from the primary", async () => {
    // Setup
    const { module, organizationsService, instanceCounts } = buildTelemetryReporting();
    const listAllOrgNames = vi.spyOn(organizationsService, "listAllOrgNames");

    // Action
    await module.instanceStatsService.report();

    // Assert
    expect(listAllOrgNames).toHaveBeenCalledWith({ readFrom: ReadFrom.Primary });
    expect(Object.entries(instanceCounts).map(([domain, { lastOptions }]) => [domain, lastOptions])).toEqual(
      Object.keys(instanceCounts).map((domain) => [domain, { readFrom: ReadFrom.Primary }])
    );
  });
});
