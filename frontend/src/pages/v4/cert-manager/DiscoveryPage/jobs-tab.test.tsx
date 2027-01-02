// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PkiDiscoveryType } from "@app/hooks/api/pkiDiscovery/types";

import { JobsTab } from "./jobs-tab";

const state = vi.hoisted(() => ({
  subscription: { data: undefined as unknown, isPending: true, error: null as unknown },
  openUpgradeGate: vi.fn(),
  jobs: {
    data: { discoveries: [] as unknown[], totalCount: 0 } as unknown,
    error: null as unknown
  },
  offsets: [] as number[]
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useSubscription: () => state.subscription,
    useTriggerScan: () => ({ isPending: false, mutateAsync: vi.fn() }),
    useWatchScans: () => undefined,
    useDiscoveries: ({ offset }: { offset: number }) => {
      state.offsets.push(offset);
      return { ...state.jobs, isPending: false, isFetching: false, refetch: vi.fn() };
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
  DeleteDiscoveryDialog: () => null
}));

vi.mock("./job-sheet", () => ({
  DiscoveryJobSheet: ({ open, discovery }: { open: boolean; discovery?: unknown }) =>
    open && !discovery ? <div>Create job sheet</div> : null
}));

vi.mock("../../access/permissions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOrgId: () => "org-1"
}));

vi.mock("../../license", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useUpgradeGate: () => ({
    openUpgradeGate: state.openUpgradeGate,
    closeUpgradeGate: vi.fn(),
    upgradeGate: null
  })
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
  state.openUpgradeGate = vi.fn();
  state.jobs = { data: { discoveries: [], totalCount: 0 }, error: null };
  state.offsets = [];
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const renderWithPlan = (subscription: typeof state.subscription) => {
  state.subscription = subscription;
  React.act(() =>
    root.render(
      <TooltipProvider>
        <JobsTab orgId="org-1" projectId="project-1" />
      </TooltipProvider>
    )
  );
};

const addJobButtons = () =>
  [...host.querySelectorAll("button")].filter((item) => item.textContent?.startsWith("Add job"));

const entryPoints = [
  { name: "toolbar", index: 0 },
  { name: "empty state", index: 1 }
];

const clickAddJob = (index: number) => {
  const buttons = addJobButtons();
  expect(buttons, "Missing an Add job button").toHaveLength(2);
  React.act(() => buttons[index].click());
};

describe.each(entryPoints)("Add job in the $name", ({ index }) => {
  it("opens neither the upgrade prompt nor the form while the plan loads", () => {
    renderWithPlan({ data: undefined, isPending: true, error: null });
    expect(addJobButtons()[index].getAttribute("aria-disabled")).toBe("true");
    expect(host.textContent).toContain("Checking your plan");
    clickAddJob(index);
    expect(state.openUpgradeGate).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Create job sheet");
  });

  it("opens the form and lets the server check the plan when it failed to load", () => {
    renderWithPlan({ data: undefined, isPending: false, error: new Error("Plan is unavailable") });
    clickAddJob(index);
    expect(state.openUpgradeGate).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Create job sheet");
  });

  it("offers the upgrade when the loaded plan has no certificate discovery", () => {
    renderWithPlan({ data: { pkiDiscovery: false }, isPending: false, error: null });
    clickAddJob(index);
    expect(state.openUpgradeGate).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("Create job sheet");
  });

  it("opens the form when the loaded plan has certificate discovery", () => {
    renderWithPlan({ data: { pkiDiscovery: true }, isPending: false, error: null });
    clickAddJob(index);
    expect(state.openUpgradeGate).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Create job sheet");
  });
});

describe("the +N chip in a job row", () => {
  const connections = ["aws-prod", "aws-staging"];
  const regions = ["us-east-1", "eu-west-1", "ap-south-1"];

  it.each([
    { column: "Target", chipLabel: "+1", items: connections },
    { column: "Scope", chipLabel: "+2", items: regions }
  ])("shows every $column item on hover", async ({ chipLabel, items }) => {
    state.jobs = {
      data: {
        discoveries: [
          {
            id: "job-1",
            name: "ACM job",
            discoveryType: PkiDiscoveryType.AwsAcm,
            isActive: true,
            targetConfig: { regions },
            connections: connections.map((name) => ({ id: name, name }))
          }
        ],
        totalCount: 1
      },
      error: null
    };
    renderWithPlan({ data: { pkiDiscovery: true }, isPending: false, error: null });

    const chip = [...host.querySelectorAll<HTMLElement>('[data-slot="badge"]')].find(
      (badge) => badge.textContent === chipLabel
    );
    expect(chip, `Missing the ${chipLabel} chip`).toBeDefined();
    expect(chip!.closest("tr")?.querySelector('a[data-slot="row-link"]')).not.toBeNull();
    // jsdom has no layout: without this attribute the row's link covers the chip and takes the hover.
    expect(chip!.hasAttribute("data-row-interactive")).toBe(true);

    React.act(() => {
      chip!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(items.join(", "))
    );
  });
});

describe("the page shown when jobs disappear", () => {
  const plan = { data: { pkiDiscovery: true }, isPending: false, error: null };

  const openLastPage = () => {
    state.jobs = { data: { discoveries: [], totalCount: 51 }, error: null };
    renderWithPlan(plan);
    const next = host.querySelector<HTMLButtonElement>('button[aria-label="Go to next page"]');
    expect(next, "Missing Next page").not.toBeNull();
    React.act(() => next!.click());
    React.act(() => next!.click());
    expect(state.offsets.at(-1)).toBe(50);
  };

  it("moves to the last page left when the only job on the last page is deleted", () => {
    openLastPage();
    state.jobs = { data: { discoveries: [], totalCount: 50 }, error: null };
    renderWithPlan(plan);
    expect(state.offsets.at(-1)).toBe(25);
  });

  it("stays on the page when it fails to load, so Try again retries it", () => {
    openLastPage();
    state.jobs = { data: undefined, error: new Error("Network Error") };
    renderWithPlan(plan);
    expect(state.offsets.at(-1)).toBe(50);
  });
});
