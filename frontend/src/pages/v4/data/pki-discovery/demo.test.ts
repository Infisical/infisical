// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  PkiCloudLocationKind,
  PkiDiscoveryType,
  type TPkiInstallation
} from "@app/hooks/api/pkiDiscovery/types";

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

it("shows AWS installations the way a scan saves them", () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let listed: TPkiInstallation[] = [];
  const Reader = () => {
    const { data } = pkiDiscoveryDemo.useInstallations({
      projectId: "internal-pki",
      search: "arn:aws"
    });
    listed = data?.installations ?? [];
    return null;
  };
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Reader)));
  act(() => root.unmount());
  const rows = listed.map(({ name, locationDetails, certificateNames, certificatesCount }) => ({
    name,
    kind: locationDetails.kind,
    inUse: locationDetails.inUse,
    certificateNames,
    certificatesCount
  }));
  expect(rows).toContainEqual({
    name: "us-east-1:app/prod-edge (123456789012)",
    kind: PkiCloudLocationKind.AwsResource,
    inUse: undefined,
    certificateNames: ["api.acme.dev", "payments.acme.dev"],
    certificatesCount: 2
  });
  expect(rows).toContainEqual({
    name: "us-east-1:acm/staging.acme.dev (b3d5f7a9)",
    kind: PkiCloudLocationKind.AwsAcmCertificate,
    inUse: false,
    certificateNames: ["staging.acme.dev"],
    certificatesCount: 1
  });
});
