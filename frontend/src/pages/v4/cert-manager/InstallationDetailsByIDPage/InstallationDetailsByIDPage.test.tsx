// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { InstallationDetailsByIDPage } from "./InstallationDetailsByIDPage";

const query = vi.hoisted(() => ({ error: null as unknown, refetch: vi.fn() }));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useInstallation: () => ({
      data: undefined,
      isPending: false,
      isFetching: false,
      error: query.error,
      refetch: query.refetch
    })
  })
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ orgId: "org-1", installationId: "installation-1" })
}));

vi.mock("../components/certificate", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useCertManagerProjectId: () => ({ projectId: "project-1", isPending: false })
}));

vi.mock("../DiscoveryPage/discovery-shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDiscoveryAccess: () => ({ isPending: false, discovery: () => true, installations: () => true })
}));

vi.mock("@app/components/PageTitle", () => ({ PageTitle: () => null }));

const axiosError = (status: number, message: string) =>
  new AxiosError(
    `Request failed with status code ${status}`,
    "ERR_BAD_RESPONSE",
    undefined,
    undefined,
    {
      data: { message },
      status,
      statusText: "",
      headers: {},
      config: { headers: new AxiosHeaders() }
    }
  );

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
  query.error = null;
  query.refetch = vi.fn();
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows a failed installation load with its message and retries it", () => {
  query.error = axiosError(500, "Installations are unavailable");
  React.act(() => root.render(<InstallationDetailsByIDPage />));
  expect(host.textContent).toContain("Couldn't load this installation");
  expect(host.textContent).toContain("Installations are unavailable");
  expect(host.textContent).not.toContain("Installation not found");
  const button = [...host.querySelectorAll("button")].find(
    (item) => item.textContent === "Try again"
  );
  expect(button, "Missing Try again button").toBeDefined();
  React.act(() => button!.click());
  expect(query.refetch).toHaveBeenCalledTimes(1);
});

it("says the installation is not found when the server hides or lacks it", () => {
  query.error = axiosError(404, "Installation not found");
  React.act(() => root.render(<InstallationDetailsByIDPage />));
  expect(host.textContent).toContain("Installation not found");
  expect(host.textContent).not.toContain("Couldn't load this installation");
});
