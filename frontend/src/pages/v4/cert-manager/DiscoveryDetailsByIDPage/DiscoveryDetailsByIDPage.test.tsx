// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PkiDiscoveryType, type TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

import { FoundInstallations, ScanRuns } from "./DiscoveryDetailsByIDPage";

const queries = vi.hoisted(() => ({
  scanHistory: { error: null as unknown, refetch: vi.fn() },
  installations: { error: null as unknown, refetch: vi.fn() }
}));

const failedQuery = ({ error, refetch }: { error: unknown; refetch: () => void }) => ({
  data: undefined,
  isPending: false,
  isFetching: false,
  error,
  refetch
});

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useScanHistory: () => failedQuery(queries.scanHistory),
    useInstallations: () => failedQuery(queries.installations),
    useTriggerScan: () => ({ isPending: false, mutateAsync: vi.fn() })
  })
}));

vi.mock("../DiscoveryPage/discovery-shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDiscoveryAccess: () => ({ isPending: false, discovery: () => true, installations: () => true })
}));

vi.mock("../../components/use-page-size", () => ({
  usePageSize: () => [10, vi.fn(), () => false]
}));

vi.mock("../../links", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGo: () => ({ link: (href: string) => ({ href }) })
}));

const serverError = (message: string) =>
  new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE", undefined, undefined, {
    data: { message },
    status: 500,
    statusText: "Internal Server Error",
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
  render(<ScanRuns discovery={discovery} projectId="project-1" scanPollMs={false} />);
  expect(host.textContent).toContain("Couldn't load scan runs");
  expect(host.textContent).toContain("Scan history is unavailable");
  expect(host.textContent).not.toContain("No scans yet");
  clickTryAgain();
  expect(queries.scanHistory.refetch).toHaveBeenCalledTimes(1);
});

it("shows a failed installations load with its message and retries it", () => {
  queries.installations.error = serverError("Installations are unavailable");
  render(
    <FoundInstallations
      orgId="org-1"
      discoveryId="discovery-1"
      projectId="project-1"
      scanPollMs={false}
    />
  );
  expect(host.textContent).toContain("Couldn't load installations");
  expect(host.textContent).toContain("Installations are unavailable");
  expect(host.textContent).not.toContain("No installations found");
  clickTryAgain();
  expect(queries.installations.refetch).toHaveBeenCalledTimes(1);
});
