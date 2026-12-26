// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PkiCloudLocationKind,
  PkiInstallationLocationType,
  type TPkiInstallation
} from "@app/hooks/api/pkiDiscovery/types";

import { InstallationsTab } from "./installations-tab";

const state = vi.hoisted(() => ({
  total: undefined as number | undefined,
  rows: [] as unknown[],
  offsets: [] as number[]
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useWatchRescan: () => vi.fn(),
    useInstallations: ({ offset }: { offset: number }) => {
      state.offsets.push(offset);
      return {
        data:
          state.total === undefined
            ? undefined
            : { installations: state.rows, totalCount: state.total },
        isPending: false,
        isFetching: false,
        error: state.total === undefined ? new Error("Network Error") : null,
        refetch: vi.fn()
      };
    }
  })
}));

vi.mock("./discovery-shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDiscoveryAccess: () => ({
    isPending: false,
    discovery: () => true,
    installations: () => true
  }),
  DeleteInstallationDialog: () => null,
  EditInstallationDialog: () => null,
  KeystorePasswordDialog: () => null
}));

vi.mock("../../components/use-page-size", () => ({
  usePageSize: () => [25, vi.fn(), (total: number) => total > 25]
}));

vi.mock("../../links", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGo: () => ({ link: (href: string) => ({ href }) })
}));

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
  state.offsets = [];
  state.rows = [];
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const renderWithTotal = (total: number | undefined) => {
  state.total = total;
  React.act(() =>
    root.render(
      <TooltipProvider>
        <InstallationsTab orgId="org-1" projectId="project-1" />
      </TooltipProvider>
    )
  );
};

const openPageTwo = () => {
  renderWithTotal(26);
  React.act(() =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Go to next page"]')!.click()
  );
  expect(state.offsets.at(-1)).toBe(25);
};

it("moves back when the only installation on the last page is deleted", () => {
  openPageTwo();
  renderWithTotal(25);
  expect(state.offsets.at(-1)).toBe(0);
});

it("stays on the page when it fails to load", () => {
  openPageTwo();
  renderWithTotal(undefined);
  expect(state.offsets.at(-1)).toBe(25);
});

const awsRow = (extra: Partial<TPkiInstallation>) =>
  ({
    id: "installation-1",
    name: "us-east-1:app/api-alb (798924783693)",
    locationType: PkiInstallationLocationType.Cloud,
    locationDetails: {
      kind: PkiCloudLocationKind.AwsResource,
      awsService: "elasticloadbalancing"
    },
    lastSeenAt: "2026-12-18T11:43:00.000Z",
    ...extra
  }) as TPkiInstallation;

const showRow = (extra: Partial<TPkiInstallation>) => {
  state.rows = [awsRow(extra)];
  renderWithTotal(1);
};
const cell = (header: string) => {
  const index = [...host.querySelectorAll("thead th")].findIndex((head) =>
    head.textContent?.startsWith(header)
  );
  expect(index, `Missing the ${header} column`).toBeGreaterThan(-1);
  return host.querySelectorAll<HTMLElement>("tbody tr:first-child > *")[index];
};

// Measured in Chromium at a 1440px viewport, where the table gets 1120px, 40 of it for the row menu.
const nameColumnAt1440 = () =>
  1080 -
  [...host.querySelectorAll<HTMLElement>("thead th")]
    .slice(1)
    .reduce((sum, head) => sum + parseFloat(head.style.width || "0"), 0);

it("leaves the name room to show an ACM certificate whole on a 1440px screen", () => {
  showRow({});
  // us-east-1:acm/pki666-test.example.com (bb09c29e), with its icon, link chevron and cell padding.
  expect(nameColumnAt1440()).toBeGreaterThanOrEqual(405);
});

it("shows what each installation is", () => {
  showRow({});
  expect(cell("Type").textContent).toBe("Load Balancer");
});

it("marks an ACM certificate nothing uses beside its type, so its name keeps its room", () => {
  showRow({
    locationDetails: { kind: PkiCloudLocationKind.AwsAcmCertificate, inUse: false }
  });
  expect(cell("Type").textContent).toMatch(/^ACM storeUnattached/);
  expect(cell("Name").textContent).toBe("us-east-1:app/api-alb (798924783693)");
});

describe("the certificates of an installation", () => {
  const names = (count: number) =>
    Array.from({ length: count }, (_, index) => `app-${index + 1}.acme.com`);

  it.each([
    { certificates: "one", certificateNames: names(1), count: 1, shown: "app-1.acme.com" },
    {
      certificates: "two",
      certificateNames: names(2),
      count: 2,
      shown: "app-1.acme.com+1",
      hover: "app-1.acme.com, app-2.acme.com"
    },
    {
      certificates: "two with the same name",
      certificateNames: ["api.acme.com", "api.acme.com"],
      count: 2,
      shown: "api.acme.com+1",
      hover: "api.acme.com, api.acme.com"
    },
    {
      certificates: "twelve, of which the server names ten",
      certificateNames: names(10),
      count: 12,
      shown: "app-1.acme.com+11",
      hover: `${names(10).join(", ")}, and 2 more`
    }
  ])("reads right for $certificates", async ({ certificateNames, count, shown, hover }) => {
    showRow({ certificateNames, certificatesCount: count });
    expect(cell("Certificate").textContent).toBe(shown);
    if (!hover) return;
    const chip = [...cell("Certificate").querySelectorAll<HTMLElement>("[data-slot=badge]")].at(
      -1
    )!;
    // jsdom has no layout: without this attribute the row's link covers the chip and takes the hover.
    expect(chip.hasAttribute("data-row-interactive")).toBe(true);
    React.act(() => {
      chip.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(hover)
    );
  });

  it("is as empty as any other empty cell when there are none", () => {
    showRow({ certificateNames: [], certificatesCount: 0 });
    expect(cell("Certificate").textContent).toBe(cell("Gateway").textContent);
  });

  it("still names the first one when the server is a release behind", () => {
    showRow({ primaryCertName: "api.acme.com", certificatesCount: 2 });
    expect(cell("Certificate").textContent).toBe("api.acme.com+1");
  });
});
