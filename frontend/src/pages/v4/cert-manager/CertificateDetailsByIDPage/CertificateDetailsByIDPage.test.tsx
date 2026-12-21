// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CertificateInstallations } from "./CertificateDetailsByIDPage";

const query = vi.hoisted(() => ({ error: null as unknown, refetch: vi.fn() }));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useInstallations: () => ({
      data: undefined,
      isPending: false,
      isFetching: false,
      error: query.error,
      refetch: query.refetch
    })
  })
}));

const serverError = (message: string) =>
  new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE", undefined, undefined, {
    data: { message },
    status: 500,
    statusText: "Internal Server Error",
    headers: {},
    config: { headers: new AxiosHeaders() }
  });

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

it("shows a failed installations load with its message and retries it", () => {
  query.error = serverError("Installations are unavailable");
  React.act(() =>
    root.render(
      <TooltipProvider>
        <CertificateInstallations orgId="org-1" projectId="project-1" certificateId="cert-1" />
      </TooltipProvider>
    )
  );
  expect(host.textContent).toContain("Couldn't load installations");
  expect(host.textContent).toContain("Installations are unavailable");
  expect(host.textContent).not.toContain("Not found on any host yet");
  const button = [...host.querySelectorAll("button")].find(
    (item) => item.textContent === "Try again"
  );
  expect(button, "Missing Try again button").toBeDefined();
  React.act(() => button!.click());
  expect(query.refetch).toHaveBeenCalledTimes(1);
});
