// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { PkiDiscoveryType } from "@app/hooks/api/pkiDiscovery/types";

import { pkiDiscoveryDemo } from "./demo";

vi.mock("../../access/toast", () => ({ saved: vi.fn() }));

it("returns the job from an update in the shape a read returns, with the new connections", async () => {
  const [first, second] = pkiDiscoveryDemo.useHostConnections(
    [AppConnection.AWS],
    "internal-pki"
  ).connections;
  const created = await pkiDiscoveryDemo.useCreateDiscovery().mutateAsync({
    projectId: "internal-pki",
    name: "demo-acm",
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: { connectionIds: [first.id], regions: ["us-east-1"] }
  });
  const updated = await pkiDiscoveryDemo.useUpdateDiscovery().mutateAsync({
    discoveryId: created.id,
    targetConfig: { connectionIds: [second.id], regions: ["us-east-1"] }
  });
  expect(updated.connections).toEqual([{ id: second.id, name: second.name }]);
  // The demo's Windows job is always scanning, so another job in the project holds the slot.
  expect(updated).toMatchObject({ scanInFlight: false, projectScanInFlight: true });
});
