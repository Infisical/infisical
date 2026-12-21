// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";

import type { TCertificate } from "@app/hooks/api/certificates/types";

import {
  CertificateChain,
  CertificateDetailsByIDPage,
  CertificateInstallations
} from "./CertificateDetailsByIDPage";

type MockQuery = { error: unknown; refetch: Mock };

const queries = vi.hoisted(() => ({
  installations: { error: null, refetch: vi.fn() } as MockQuery,
  certificate: { error: null, refetch: vi.fn() } as MockQuery
}));

const failedQuery = ({ error, refetch }: MockQuery) => ({
  data: undefined,
  isPending: false,
  isFetching: false,
  error,
  refetch
});

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useInstallations: () => failedQuery(queries.installations),
    useCertificate: () => failedQuery(queries.certificate)
  })
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ orgId: "org-1", certificateId: "cert-1" }),
  useSearch: () => ({})
}));

vi.mock("../components/certificate", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useCertManagerProjectId: () => ({ projectId: "project-1", isPending: false })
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
  queries.installations = { error: null, refetch: vi.fn() };
  queries.certificate = { error: null, refetch: vi.fn() };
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

it("shows a failed installations load with its message and retries it", () => {
  queries.installations.error = axiosError(500, "Installations are unavailable");
  render(<CertificateInstallations orgId="org-1" projectId="project-1" certificateId="cert-1" />);
  expect(host.textContent).toContain("Couldn't load installations");
  expect(host.textContent).toContain("Installations are unavailable");
  expect(host.textContent).not.toContain("Not found on any host yet");
  clickTryAgain();
  expect(queries.installations.refetch).toHaveBeenCalledTimes(1);
});

it("shows a failed certificate load with its message and retries it", () => {
  queries.certificate.error = axiosError(500, "Certificates are unavailable");
  render(<CertificateDetailsByIDPage />);
  expect(host.textContent).toContain("Couldn't load this certificate");
  expect(host.textContent).toContain("Certificates are unavailable");
  expect(host.textContent).not.toContain("Certificate not found");
  clickTryAgain();
  expect(queries.certificate.refetch).toHaveBeenCalledTimes(1);
});

it("says the certificate is not found when the server hides or lacks it", () => {
  queries.certificate.error = axiosError(404, "Certificate with ID cert-1 not found");
  render(<CertificateDetailsByIDPage />);
  expect(host.textContent).toContain("Certificate not found");
  expect(host.textContent).not.toContain("Couldn't load this certificate");
});

it("shows a failed certificate chain load with its message and retries it", () => {
  const refetch = vi.fn();
  render(
    <CertificateChain
      cert={{ id: "cert-1", caId: "ca-1", commonName: "api.example.com" } as TCertificate}
      orgId="org-1"
      authoritiesQuery={{
        data: undefined,
        isPending: false,
        isFetching: false,
        error: axiosError(500, "Certificate authorities are unavailable"),
        refetch
      }}
    />
  );
  expect(host.textContent).toContain("Couldn't load the certificate chain");
  expect(host.textContent).toContain("Certificate authorities are unavailable");
  expect(host.textContent).not.toContain("This certificate");
  clickTryAgain();
  expect(refetch).toHaveBeenCalledTimes(1);
});
