// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { JobsTab } from "./jobs-tab";

const state = vi.hoisted(() => ({
  subscription: { data: undefined as unknown, isPending: true, error: null as unknown },
  openUpgradeGate: vi.fn()
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useSubscription: () => state.subscription,
    useTriggerScan: () => ({ isPending: false, mutateAsync: vi.fn() }),
    useDiscoveries: () => ({
      data: { discoveries: [], totalCount: 0 },
      isPending: false,
      isFetching: false,
      error: null,
      refetch: vi.fn()
    })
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
  usePageSize: () => [25, vi.fn(), () => false]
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

const clickAddJob = () => {
  const [button] = addJobButtons();
  expect(button, "Missing Add job button").toBeDefined();
  React.act(() => button.click());
};

it("waits for the plan instead of offering an upgrade while it loads", () => {
  renderWithPlan({ data: undefined, isPending: true, error: null });
  const buttons = addJobButtons();
  expect(buttons).toHaveLength(2);
  buttons.forEach((button) => expect(button.getAttribute("aria-disabled")).toBe("true"));
  expect(host.textContent).toContain("Checking your plan");
  clickAddJob();
  expect(state.openUpgradeGate).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Create job sheet");
});

it("lets the server decide when the plan failed to load", () => {
  renderWithPlan({ data: undefined, isPending: false, error: new Error("Plan is unavailable") });
  clickAddJob();
  expect(state.openUpgradeGate).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Create job sheet");
});

it("offers the upgrade when the loaded plan has no certificate discovery", () => {
  renderWithPlan({ data: { pkiDiscovery: false }, isPending: false, error: null });
  clickAddJob();
  expect(state.openUpgradeGate).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("Create job sheet");
});

it("opens the create sheet when the loaded plan has certificate discovery", () => {
  renderWithPlan({ data: { pkiDiscovery: true }, isPending: false, error: null });
  clickAddJob();
  expect(state.openUpgradeGate).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Create job sheet");
});
