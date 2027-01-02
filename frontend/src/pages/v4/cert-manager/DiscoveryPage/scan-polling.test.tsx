// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiRequest } from "@app/config/request";
import {
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  type TPkiDiscovery
} from "@app/hooks/api/pkiDiscovery/types";

import { DiscoveryDetailsByIDPage } from "../DiscoveryDetailsByIDPage/DiscoveryDetailsByIDPage";
import { DiscoveryJobSheet } from "./job-sheet";
import { JobsTab } from "./jobs-tab";

vi.mock("@app/config/request", () => ({
  apiRequest: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }
}));
vi.mock("@app/components/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@app/components/PageTitle", () => ({ PageTitle: () => null }));

vi.mock("../../data/adapters", async () => {
  const { pkiDiscoveryLive } = await import("../../data/pki-discovery/live");
  return {
    useV4Adapter: () => ({
      ...pkiDiscoveryLive,
      useGateways: () => ({ data: [], isPending: false, error: null }),
      useSubscription: () => ({ data: { pkiDiscovery: true }, isPending: false, error: null })
    })
  };
});
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ orgId: "org-1", discoveryId: "job-1" })
}));
vi.mock("../components/certificate", () => ({
  useCertManagerProjectId: () => ({ projectId: "project-1", isPending: false })
}));
vi.mock("../../components/connection-create-action", () => ({
  useConnectionCreateAction: () => ({ footer: null, sheet: null, created: [] })
}));
vi.mock("./discovery-shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDiscoveryAccess: () => ({ isPending: false, discovery: () => true, installations: () => true })
}));
vi.mock("../../access/permissions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOrgId: () => "org-1"
}));
vi.mock("../../license", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useUpgradeGate: () => ({ openUpgradeGate: vi.fn(), upgradeGate: null })
}));
vi.mock("../../components/use-page-size", () => ({
  usePageSize: () => [25, vi.fn(), () => false]
}));
vi.mock("../../links", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGo: () => ({ link: (href: string) => ({ href }) })
}));

const MINUTE_MS = 60_000;
const JOBS = "/api/v1/cert-manager/discovery-jobs";
const DAY_MS = 24 * 60 * MINUTE_MS;

type ServerJob = { id: string; status: PkiDiscoveryScanStatus };

const server = {
  name: "acm-job",
  editVersion: "v1",
  jobs: [] as ServerJob[],
  waitInSeconds: null as number | null,
  lastScannedAt: null as string | null,
  lastFinishedScan: null as string | null,
  scanMessage: null as string | null,
  reads: { list: 0, job: 0, installations: 0, runs: 0, scanState: 0 }
};

const inFlight = () =>
  server.jobs.filter(({ status }) =>
    [PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running].includes(status)
  );

const responseFor = ({ id, status }: ServerJob) => {
  const others = inFlight().some((job) => job.id !== id);
  return {
    id,
    projectId: "project-1",
    name: id === "job-1" ? server.name : id,
    description: null,
    editVersion: server.editVersion,
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: { connectionIds: ["aws-1"], regions: ["us-east-1"] },
    connections: [{ id: "aws-1", name: "aws-prod" }],
    isActive: true,
    isAutoScanEnabled: false,
    lastScanStatus: status,
    lastScanMessage: server.scanMessage,
    lastScannedAt: server.lastScannedAt,
    scanInFlight: inFlight().some((job) => job.id === id),
    otherScanInFlight: others,
    manualScanAvailableInSeconds: server.waitInSeconds
  };
};

const answer = (url: string) => {
  const path = url.split("?")[0];
  if (path === `${JOBS}/scan-state`) {
    server.reads.scanState += 1;
    return {
      inFlightDiscoveryIds: inFlight().map(({ id }) => id),
      runningDiscoveryIds: server.jobs
        .filter(({ status }) => status === PkiDiscoveryScanStatus.Running)
        .map(({ id }) => id),
      lastFinishedScan: server.lastFinishedScan
    };
  }
  if (path.endsWith("/scans")) {
    server.reads.runs += 1;
    return {
      scans: [{ id: "run-1", startedAt: "2026-12-22T10:00:00Z", errorMessage: server.scanMessage }],
      totalCount: 1
    };
  }
  if (path === JOBS) {
    server.reads.list += 1;
    return { discoveries: server.jobs.map(responseFor), totalCount: server.jobs.length };
  }
  if (path === "/api/v1/cert-manager/installations") {
    server.reads.installations += 1;
    return { installations: [], totalCount: 0 };
  }
  if (path.startsWith(`${JOBS}/`)) {
    server.reads.job += 1;
    return responseFor(server.jobs.find(({ id }) => path.endsWith(id))!);
  }
  return { appConnections: [] };
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();

      unobserve = vi.fn();

      disconnect = vi.fn();
    }
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn();
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: Promise.resolve(), addEventListener: vi.fn(), removeEventListener: vi.fn() }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  server.name = "acm-job";
  server.editVersion = "v1";
  server.waitInSeconds = null;
  server.lastScannedAt = null;
  server.lastFinishedScan = null;
  server.scanMessage = null;
  server.reads = { list: 0, job: 0, installations: 0, runs: 0, scanState: 0 };
  vi.mocked(apiRequest.get).mockImplementation(async (url: string) => ({ data: answer(url) }));
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => React.act(() => vi.advanceTimersByTimeAsync(ms));

const pages = {
  "jobs list": () => <JobsTab orgId="org-1" projectId="project-1" />,
  "job page": () => <DiscoveryDetailsByIDPage />,
  "edit sheet": () => (
    <DiscoveryJobSheet
      open
      projectId="project-1"
      discovery={responseFor(server.jobs[0]) as unknown as TPkiDiscovery}
      onClose={vi.fn()}
    />
  )
};

const open = async (page: keyof typeof pages, ...jobs: ServerJob[]) => {
  server.jobs = jobs;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } }
  });
  const node = pages[page]();
  await React.act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{node}</TooltipProvider>
      </QueryClientProvider>
    )
  );
  await pass(1000);
};

const { Pending, Running, Completed } = PkiDiscoveryScanStatus;
const openingReads = {
  "jobs list": { list: 1, job: 0, installations: 0, runs: 0 },
  "job page": { list: 0, job: 1, installations: 1, runs: 1 }
};
const jobReads = () => {
  const { scanState: _, ...reads } = server.reads;
  return reads;
};

it.each(["jobs list", "job page"] as const)(
  "an open %s keeps showing a scan while polls fail, and catches up once one works",
  async (page) => {
    await open(page, { id: "job-1", status: Running });
    expect(host.textContent).toContain("Running");
    const before = jobReads();

    server.jobs = [{ id: "job-1", status: Completed }];
    let failedPolls = 0;
    vi.mocked(apiRequest.get).mockImplementation(async (url: string) => {
      if (!url.endsWith("/scan-state")) return { data: answer(url) };
      failedPolls += 1;
      throw new Error("Network Error");
    });
    await pass(MINUTE_MS);
    expect(failedPolls).toBeGreaterThan(1);
    expect(host.textContent).toContain("Running");
    expect(jobReads()).toEqual(before);

    vi.mocked(apiRequest.get).mockImplementation(async (url: string) => ({ data: answer(url) }));
    await pass(MINUTE_MS);
    expect(host.textContent).not.toContain("Running");
  }
);

describe.each(["jobs list", "job page"] as const)("reads made by an open %s", (page) => {
  it.each([
    ["nothing scans", Completed, Completed],
    ["its own job scans", Running, Completed],
    ["its own job waits to scan", Pending, Completed],
    ["another job scans", Completed, Running]
  ])("don't repeat while %s", async (_, own, other) => {
    await open(page, { id: "job-1", status: own }, { id: "job-2", status: other });
    expect(jobReads()).toEqual(openingReads[page]);
    await pass(60 * MINUTE_MS);
    expect(jobReads()).toEqual(openingReads[page]);
  });

  it("happen once more when a scan starts to run, and once more when it ends", async () => {
    await open(page, { id: "job-1", status: Pending });
    const times = (count: number) =>
      Object.fromEntries(
        Object.entries(openingReads[page]).map(([key, reads]) => [key, reads * count])
      );
    server.jobs = [{ id: "job-1", status: Running }];
    await pass(MINUTE_MS);
    expect(host.textContent).toContain("Running");
    expect(jobReads()).toEqual(times(2));
    server.jobs = [{ id: "job-1", status: Completed }];
    await pass(MINUTE_MS);
    expect(host.textContent).not.toContain("Running");
    expect(jobReads()).toEqual(times(3));
  });

  const finishShortScan = () => {
    server.lastFinishedScan = "scan-2";
    server.lastScannedAt = "2026-03-04T05:06:00";
    server.scanMessage = "Skipped eu-west-1";
  };
  const expectNewResult = () => expect(host.textContent).toContain("Mar 4, 2026 05:06");

  it("happen once more after a scan that started and ended between two polls", async () => {
    await open(page, { id: "job-1", status: Completed });
    expect(host.textContent).toContain("Never");
    finishShortScan();
    await pass(31_000);
    expectNewResult();
    const once = Object.fromEntries(
      Object.entries(openingReads[page]).map(([key, reads]) => [key, reads * 2])
    );
    expect(jobReads()).toEqual(once);
    await pass(60 * MINUTE_MS);
    expect(jobReads()).toEqual(once);
  });

  it("come after the first scan state, so a scan that ends while the page opens isn't missed", async () => {
    let isJobAnswered = false;
    vi.mocked(apiRequest.get).mockImplementation(async (url: string) => {
      const isScanState = url.endsWith("/scan-state");
      // The scan ends right after the server answers the job, and a scan state asked for before that comes back later.
      if (isScanState) {
        await new Promise((resolve) => {
          setTimeout(resolve, 200);
        });
        if (isJobAnswered) finishShortScan();
        return { data: answer(url) };
      }
      const data = answer(url);
      isJobAnswered = true;
      return { data };
    });
    await open(page, { id: "job-1", status: Completed });
    await pass(31_000);
    expectNewResult();
  });

  it("happen again when the first scan state failed and a scan ended before the next one", async () => {
    let failures = 0;
    vi.mocked(apiRequest.get).mockImplementation(async (url: string) => {
      if (url.endsWith("/scan-state") && failures < 2) {
        failures += 1;
        throw new Error("Network Error");
      }
      return { data: answer(url) };
    });
    await open(page, { id: "job-1", status: Completed });
    expect(host.textContent).toContain("Never");
    finishShortScan();
    await pass(61_000);
    expectNewResult();
  });

  it("pick up a scan started elsewhere", async () => {
    await open(page, { id: "job-1", status: Completed });
    server.jobs = [{ id: "job-1", status: Running }];
    await pass(31_000);
    expect(host.textContent).toContain("Running");
  });
});

it("polls the scan state every 5 seconds for 5 minutes, then every 30", async () => {
  await open("jobs list", { id: "job-1", status: Running });
  const opening = server.reads.scanState;
  await pass(5 * MINUTE_MS);
  const fast = server.reads.scanState - opening;
  expect(fast).toBeGreaterThanOrEqual(59);
  expect(fast).toBeLessThanOrEqual(61);
  await pass(5 * MINUTE_MS);
  expect(server.reads.scanState - opening - fast).toBeLessThanOrEqual(11);
});

describe("the edit sheet", () => {
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLElement>("button")].find((element) =>
      element.textContent?.includes(text)
    );
  const click = async (element?: HTMLElement | null) => {
    expect(element, "Missing a control").toBeTruthy();
    await React.act(async () => element!.click());
    await pass(500);
  };
  it("doesn't read the job while it is open", async () => {
    await open("edit sheet", { id: "job-1", status: Completed });
    expect(document.body.textContent).toContain("Edit acm-job");
    await pass(60 * MINUTE_MS);
    expect(server.reads.job).toBe(0);
  });

  it("reads the job once after a 409, and shows its new name in the title and the form", async () => {
    await open("edit sheet", { id: "job-1", status: Completed });
    expect(document.body.textContent).toContain("Edit acm-job");
    await click(button("Continue"));
    await click(button("Continue"));
    server.name = "renamed-job";
    server.editVersion = "v2";
    vi.mocked(apiRequest.patch).mockRejectedValueOnce(
      new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
        data: { error: "StaleDiscoveryJobEdit", message: "This discovery job changed." },
        status: 409,
        statusText: "",
        headers: {},
        config: { headers: new AxiosHeaders() }
      } as AxiosResponse)
    );
    await click(button("Save changes"));
    expect(apiRequest.patch).toHaveBeenCalledTimes(1);
    expect(server.reads.job).toBe(1);
    expect(document.body.textContent).toContain("Edit renamed-job");
    expect(document.body.textContent).not.toContain("Edit acm-job");
    expect([...document.querySelectorAll("input")].map(({ value }) => value)).toContain(
      "renamed-job"
    );
  });
});

describe("the 24-hour wait", () => {
  const runScan = () => host.querySelector<HTMLElement>("tbody button[data-slot=button]")!;

  // The wait is counted from the response, so the time the browser thinks it is never matters.
  it.each([
    ["right", 0],
    ["a day fast", DAY_MS],
    ["a day slow", -DAY_MS]
  ])("lasts as long as the server says when the browser's clock is %s", async (_, skew) => {
    const startedAt = Date.now();
    vi.setSystemTime(startedAt + skew);
    server.lastScannedAt = new Date(startedAt - 23 * 60 * MINUTE_MS).toISOString();
    server.waitInSeconds = 3600;
    await open("jobs list", { id: "job-1", status: Completed });
    expect(runScan().getAttribute("aria-disabled")).toBe("true");
    await pass(59 * MINUTE_MS);
    expect(runScan().getAttribute("aria-disabled")).toBe("true");
    await pass(MINUTE_MS);
    expect(runScan().getAttribute("aria-disabled")).not.toBe("true");
  });
});
