// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  PkiCloudLocationKind,
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  type TPkiDiscovery,
  type TPkiDiscoveryScan,
  type TPkiInstallation
} from "@app/hooks/api/pkiDiscovery/types";

import { runScanBlockedReason } from "../../cert-manager/DiscoveryPage/scan-cooldown";
import { pkiDiscoveryDemo } from "./demo";

const router = vi.hoisted(() => ({ search: {} as { scenario?: string } }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { search: router.search } })
}));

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
  expect(updated).toMatchObject({ scanInFlight: false, otherScanInFlight: false });
});

describe("running a sample job", () => {
  afterEach(() => {
    vi.useRealTimers();
    router.search = {};
  });

  const read = <T>(useRead: () => T) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    let result: T | undefined;
    const Reader = () => {
      result = useRead();
      return null;
    };
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Reader)));
    act(() => root.unmount());
    return result as T;
  };
  const jobs = (): TPkiDiscovery[] =>
    read(() => pkiDiscoveryDemo.useDiscoveries({ projectId: "internal-pki" })).data?.discoveries ??
    [];
  const latestRun = (discoveryId: string): TPkiDiscoveryScan | undefined =>
    read(() => pkiDiscoveryDemo.useScanHistory({ discoveryId })).data?.scans[0];
  // Jobs another test created don't count: they can always be run.
  const runnable = () =>
    jobs().filter(
      (job) => job.name !== "demo-acm" && !runScanBlockedReason(job, { isStarting: false })
    );

  it("shows a running job, and no job to run, in the scan-running scenario", () => {
    router.search = { scenario: "scan-running" };
    const windows = jobs().find(({ name }) => name === "windows-iis-hosts")!;
    expect(windows.lastScanStatus).toBe(PkiDiscoveryScanStatus.Running);
    expect(latestRun(windows.id)?.status).toBe(PkiDiscoveryScanStatus.Running);
    expect(runnable()).toEqual([]);
  });

  it("works on at least one job, before and after a scan is triggered", async () => {
    vi.useFakeTimers();
    const [job] = runnable();
    expect(job).toBeDefined();
    await pkiDiscoveryDemo
      .useTriggerScan()
      .mutateAsync({ discoveryId: job.id, projectId: "internal-pki" });
    expect(latestRun(job.id)?.status).toBe(PkiDiscoveryScanStatus.Running);
    expect(runnable()).toEqual([]);

    vi.advanceTimersByTime(60_000);
    expect(latestRun(job.id)?.status).toBe(PkiDiscoveryScanStatus.Completed);
    expect(jobs().find(({ id }) => id === job.id)?.lastScanStatus).toBe(
      PkiDiscoveryScanStatus.Completed
    );
    expect(runnable().length).toBeGreaterThan(0);
  });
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
