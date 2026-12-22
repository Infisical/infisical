// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PkiCloudLocationKind,
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  type TPkiDiscovery
} from "@app/hooks/api/pkiDiscovery/types";

import { DiscoveryDetailsByIDPage, FoundInstallations, ScanRuns } from "./DiscoveryDetailsByIDPage";

const queries = vi.hoisted(() => ({
  scanHistory: { error: null as unknown, refetch: vi.fn() },
  installations: { error: null as unknown, refetch: vi.fn() },
  discovery: { data: undefined as unknown, error: null as unknown },
  total: undefined as number | undefined,
  rows: [] as unknown[],
  offsets: [] as number[]
}));

const tableQuery = (
  { error, refetch }: { error: unknown; refetch: () => void },
  { offset = 0 }: { offset?: number },
  rows: "scans" | "installations"
) => {
  queries.offsets.push(offset);
  return {
    data:
      queries.total === undefined ? undefined : { [rows]: queries.rows, totalCount: queries.total },
    isPending: false,
    isFetching: false,
    error,
    refetch
  };
};

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useScanHistory: (dto: { offset?: number }) => tableQuery(queries.scanHistory, dto, "scans"),
    useInstallations: (dto: { offset?: number }) =>
      tableQuery(queries.installations, dto, "installations"),
    useTriggerScan: () => ({ isPending: false, mutateAsync: vi.fn() }),
    useDiscovery: () => ({
      ...queries.discovery,
      isPending: false,
      isFetching: false,
      refetch: vi.fn()
    }),
    useWatchScans: () => undefined,
    useLoadDiscovery: () => vi.fn(),
    useGateways: () => ({ data: [], isPending: false, error: null }),
    useHostConnections: () => ({ connections: [], isPending: false, error: null }),
    useCreateDiscovery: () => ({ mutateAsync: vi.fn() }),
    useUpdateDiscovery: () => ({ mutateAsync: vi.fn() }),
    useDeleteDiscovery: () => ({ mutateAsync: vi.fn() })
  })
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ orgId: "org-1", discoveryId: "discovery-1" })
}));

vi.mock("@app/components/PageTitle", () => ({ PageTitle: () => null }));

vi.mock("../components/certificate", () => ({
  useCertManagerProjectId: () => ({ projectId: "project-1", isPending: false })
}));

vi.mock("../../components/connection-create-action", () => ({
  useConnectionCreateAction: () => ({ footer: null, sheet: null, created: [] })
}));

vi.mock("../DiscoveryPage/discovery-shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDiscoveryAccess: () => ({ isPending: false, discovery: () => true, installations: () => true })
}));

vi.mock("../../components/use-page-size", () => ({
  usePageSize: () => [10, vi.fn(), (total: number) => total > 10]
}));

vi.mock("../../links", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGo: () => ({ link: (href: string) => ({ href }) })
}));

const serverError = (message: string, status = 500) =>
  new AxiosError(`Request failed with status code ${status}`, undefined, undefined, undefined, {
    data: { message },
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() }
  });

const discovery = {
  id: "discovery-1",
  name: "Production ACM",
  discoveryType: PkiDiscoveryType.AwsAcm
} as TPkiDiscovery;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();

      unobserve = vi.fn();

      disconnect = vi.fn();
    }
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queries.scanHistory = { error: null, refetch: vi.fn() };
  queries.installations = { error: null, refetch: vi.fn() };
  queries.discovery = { data: undefined, error: null };
  queries.total = undefined;
  queries.rows = [];
  queries.offsets = [];
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: Promise.resolve(), addEventListener: vi.fn(), removeEventListener: vi.fn() }
  });
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (node: React.ReactNode) =>
  React.act(() => root.render(<TooltipProvider>{node}</TooltipProvider>));

const clickTryAgain = () => {
  const button = [...host.querySelectorAll("button")].find(
    (item) => item.textContent === "Try again"
  );
  expect(button, "Missing Try again button").toBeDefined();
  React.act(() => button!.click());
};

it("shows a failed scan history load with its message and retries it", () => {
  queries.scanHistory.error = serverError("Scan history is unavailable");
  render(<ScanRuns discovery={discovery} projectId="project-1" />);
  expect(host.textContent).toContain("Couldn't load scan runs");
  expect(host.textContent).toContain("Scan history is unavailable");
  expect(host.textContent).not.toContain("No scans yet");
  clickTryAgain();
  expect(queries.scanHistory.refetch).toHaveBeenCalledTimes(1);
});

it("shows a failed installations load with its message and retries it", () => {
  queries.installations.error = serverError("Installations are unavailable");
  render(<FoundInstallations orgId="org-1" discovery={discovery} projectId="project-1" />);
  expect(host.textContent).toContain("Couldn't load installations");
  expect(host.textContent).toContain("Installations are unavailable");
  expect(host.textContent).not.toContain("No installations found");
  clickTryAgain();
  expect(queries.installations.refetch).toHaveBeenCalledTimes(1);
});

// Measured in Chromium at a 1440px viewport, where the table gets 710px.
const nameColumnAt1440 = () =>
  710 -
  [...host.querySelectorAll<HTMLElement>("thead th")]
    .slice(1)
    .reduce((sum, head) => sum + parseFloat(head.style.width || "0"), 0);

describe("a scan run", () => {
  const showRun = (run: object) => {
    queries.total = 1;
    queries.rows = [
      {
        id: "scan-1",
        startedAt: "2026-12-18T11:43:00.000Z",
        completedAt: "2026-12-18T11:44:00.000Z",
        status: PkiDiscoveryScanStatus.Completed,
        targetsScannedCount: 3,
        targetsFailedCount: 0,
        certificatesFoundCount: 4,
        installationsFoundCount: 5,
        installationsRemovedCount: 6,
        errorMessage: null,
        ...run
      }
    ];
    render(<ScanRuns discovery={discovery} projectId="project-1" />);
    return [...host.querySelectorAll<HTMLElement>("tbody tr:first-child > *")];
  };
  const tooltipOf = async (element?: Element | null) => {
    expect(element, "Missing the element to hover").toBeTruthy();
    React.act(() => {
      element!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector("[role=tooltip]")).not.toBeNull());
    return document.querySelector("[role=tooltip]")!.textContent;
  };

  it("counts only the regions that were read completely, out of all of them", () => {
    expect(showRun({ targetsFailedCount: 1 })[2].textContent).toBe("2 of 3");
    expect(showRun({ targetsFailedCount: 3 })[2].textContent).toBe("0 of 3");
    expect(showRun({ targetsFailedCount: 0 })[2].textContent).toBe("3");
    expect(showRun({ targetsFailedCount: undefined })[2].textContent).toBe("3");
  });

  it("says how many regions the list leaves out, from the total", async () => {
    const target = {
      connectionName: "aws-prod",
      accountId: "123456789012",
      region: "us-east-1",
      status: "failed"
    };
    const cells = showRun({
      targetsScannedCount: 60,
      targetsFailedCount: 50,
      scannedTargets: Array.from({ length: 50 }, () => target)
    });
    expect(cells[2].textContent).toBe("10 of 60");
    expect(await tooltipOf(cells[2].querySelector("span"))).toContain("and 40 more");
  });

  it("explains Installations removed on the column's header", async () => {
    showRun({});
    const header = host.querySelector('thead th[data-column="removed"]');
    expect(header?.textContent).toBe("Installations removed");
    expect(await tooltipOf(header?.querySelector("[tabindex='0']"))).toContain(
      "Installations no longer found in a region or namespace the scan read completely."
    );
  });

  it("gives its message on the status, which is on screen at 1440px when the Message column isn't", async () => {
    const cells = showRun({ errorMessage: "Skipped eu-west-1" });
    const left = [...host.querySelectorAll<HTMLElement>("thead th")]
      .slice(0, 2)
      .reduce((sum, head) => sum + parseFloat(head.style.width || "0"), 0);
    expect(left).toBeLessThan(710);
    expect(await tooltipOf(cells[1].querySelector("[data-slot=badge]"))).toContain(
      "Skipped eu-west-1"
    );
  });
});

describe("the installations a job found", () => {
  const headers = () => [...host.querySelectorAll("thead th")].map((head) => head.textContent);
  const show = (discoveryType: PkiDiscoveryType, row: object) => {
    queries.total = 1;
    queries.rows = [
      {
        id: "installation-1",
        name: "us-east-1:acm/api.acme.com (7c1e3a5f)",
        lastSeenAt: "2026-12-18T11:43:00.000Z",
        ...row
      }
    ];
    render(
      <FoundInstallations
        orgId="org-1"
        discovery={{ ...discovery, discoveryType }}
        projectId="project-1"
      />
    );
  };

  it("shows an ACM certificate's type, that nothing uses it, and every certificate count", () => {
    show(PkiDiscoveryType.AwsAcm, {
      locationType: PkiInstallationLocationType.Cloud,
      locationDetails: { kind: PkiCloudLocationKind.AwsAcmCertificate, inUse: false },
      certificateNames: ["api.acme.com", "admin.acme.com"],
      certificatesCount: 2
    });
    expect(headers()).toEqual(["Name", "Type", "Certificate", "Last seen"]);
    // us-east-1:acm/sheen.com (223435da), with its link chevron and cell padding.
    expect(nameColumnAt1440()).toBeGreaterThanOrEqual(291);
    const cells = [...host.querySelectorAll("tbody tr:first-child > *")].map(
      (item) => item.textContent
    );
    expect(cells[0]).toBe("us-east-1:acm/api.acme.com (7c1e3a5f)");
    expect(cells[1]).toMatch(/^ACM storeUnattached/);
    expect(cells[2]).toBe("api.acme.com+1");
  });

  it("shows the day an installation was last seen, and the time on hover", async () => {
    show(PkiDiscoveryType.AwsAcm, {
      locationType: PkiInstallationLocationType.Cloud,
      locationDetails: { kind: PkiCloudLocationKind.AwsAcmCertificate },
      lastSeenAt: "2026-12-18T11:43:00"
    });
    const day = [...host.querySelectorAll("tbody span")].find(
      (item) => item.textContent === "Dec 18, 2026"
    )!;
    // jsdom has no layout: without this attribute the row's link covers the day and takes the hover.
    expect(day.hasAttribute("data-row-interactive")).toBe(true);
    React.act(() => {
      day.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Dec 18, 2026 11:43")
    );
  });

  it("keeps the gateway for jobs that scan through one", () => {
    show(PkiDiscoveryType.Network, {
      locationType: PkiInstallationLocationType.Network,
      locationDetails: { gatewayName: "prod-us-east" }
    });
    expect(headers()).toEqual(["Name", "Type", "Certificate", "Gateway", "Last seen"]);
    expect(host.textContent).toContain("TLS endpoint");
    expect(host.textContent).toContain("prod-us-east");
  });
});

const tables = {
  "scan runs": () => <ScanRuns discovery={discovery} projectId="project-1" />,
  "found installations": () => (
    <FoundInstallations orgId="org-1" discovery={discovery} projectId="project-1" />
  )
};

describe.each(Object.entries(tables))("the page of %s", (_, table) => {
  const openPageTwo = () => {
    queries.total = 11;
    render(table());
    React.act(() =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Go to next page"]')!.click()
    );
    expect(queries.offsets.at(-1)).toBe(10);
  };

  it("moves back when the last page empties", () => {
    openPageTwo();
    queries.total = 10;
    render(table());
    expect(queries.offsets.at(-1)).toBe(0);
  });

  it("stays when the page fails to load", () => {
    openPageTwo();
    queries.total = undefined;
    render(table());
    expect(queries.offsets.at(-1)).toBe(10);
  });
});

describe("the job page after a refetch fails", () => {
  const job = {
    ...discovery,
    discoveryType: PkiDiscoveryType.LinuxServer,
    editVersion: "1",
    isActive: true,
    targetConfig: { connectionIds: [], searchFolderPaths: ["/etc/ssl"] },
    connections: []
  } as unknown as TPkiDiscovery;

  const refetchFailsWith = (error: unknown) => {
    queries.discovery = { data: job, error };
    render(<DiscoveryDetailsByIDPage />);
  };
  const open = (item: string) => {
    queries.discovery = { data: job, error: null };
    render(<DiscoveryDetailsByIDPage />);
    const more = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("More")
    );
    React.act(() => {
      more!.focus();
      more!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const entry = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((element) =>
      element.textContent?.includes(item)
    );
    expect(entry, `Missing ${item}`).toBeDefined();
    React.act(() => entry!.click());
    expect(document.querySelector("[role=dialog], [role=alertdialog]")).not.toBeNull();
  };

  it.each([404, 403])("shows that the job is gone after a %i, though it is cached", (status) => {
    refetchFailsWith(null);
    expect(host.textContent).toContain("Production ACM");
    refetchFailsWith(serverError("Discovery job not found", status));
    expect(host.textContent).toContain("Discovery job not found");
    expect(host.textContent).not.toContain("Production ACM");
  });

  it.each([
    ["server error", serverError("Unavailable")],
    ["network error", new AxiosError("Network Error", "ERR_NETWORK")]
  ])("keeps showing the cached job after a %s", (_, error) => {
    refetchFailsWith(error);
    expect(host.textContent).toContain("Production ACM");
    expect(host.textContent).not.toContain("Discovery job not found");
  });

  it.each(["Edit job", "Delete job"])("closes what %s opened along with the page", (item) => {
    open(item);
    refetchFailsWith(serverError("Discovery job not found", 404));
    expect(host.textContent).toContain("Discovery job not found");
    expect(document.querySelector("[role=dialog], [role=alertdialog]")).toBeNull();
    expect(document.body.style.pointerEvents).not.toBe("none");
    expect(host.getAttribute("aria-hidden")).toBeNull();
  });
});
