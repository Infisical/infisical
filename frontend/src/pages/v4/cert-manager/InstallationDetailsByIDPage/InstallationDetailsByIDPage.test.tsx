// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  PkiCloudLocationKind,
  PkiInstallationLocationType,
  type TPkiInstallation,
  type TPkiInstallationCert
} from "@app/hooks/api/pkiDiscovery/types";

import { InstallationDetailsByIDPage } from "./InstallationDetailsByIDPage";

const query = vi.hoisted(() => ({
  data: undefined as unknown,
  error: null as unknown,
  refetch: vi.fn()
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useWatchRescan: () => vi.fn(),
    useInstallation: () => ({
      data: query.data,
      isPending: false,
      isFetching: false,
      error: query.error,
      refetch: query.refetch
    }),
    useDeleteInstallation: () => ({ mutateAsync: vi.fn() })
  })
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ orgId: "org-1", installationId: "installation-1" })
}));

vi.mock("../../links", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGo: () => ({ link: (href: string) => ({ href }) })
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
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: Promise.resolve(), addEventListener: vi.fn(), removeEventListener: vi.fn() }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  query.data = undefined;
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

const show = (
  locationType: PkiInstallationLocationType,
  locationDetails: TPkiInstallation["locationDetails"],
  certificates: Partial<TPkiInstallationCert>[] = []
) => {
  query.data = {
    id: "installation-1",
    name: "api",
    locationType,
    locationDetails,
    certificates,
    lastSeenAt: "2026-12-18T11:43:00.000Z",
    createdAt: "2026-12-04T10:52:00.000Z"
  };
  React.act(() => root.render(<InstallationDetailsByIDPage />));
};

it("shows an ACM certificate's type beside its service, and that nothing uses it", () => {
  show(PkiInstallationLocationType.Cloud, {
    kind: PkiCloudLocationKind.AwsAcmCertificate,
    awsService: "acm",
    inUse: false
  });
  expect(host.querySelector("header")?.textContent).toContain("Unattached");
  expect(host.textContent).toContain("TypeACM storeServiceAWS Certificate Manager");
});

it("shows the type of an installation outside AWS, which is never unattached", () => {
  show(PkiInstallationLocationType.Network, { fqdn: "api.acme.com", port: 443 });
  expect(host.textContent).toContain("TypeTLS endpoint");
  expect(host.textContent).not.toContain("Unattached");
});

it.each([
  ["still valid", "2099-01-01T00:00:00.000Z"],
  ["expired", "2020-01-01T00:00:00.000Z"]
])("shows a revoked certificate that is %s as Revoked", (_, notAfter) => {
  show(PkiInstallationLocationType.Network, { fqdn: "api.acme.com", port: 443 }, [
    { certificateId: "revoked", commonName: "old.acme.com", status: "revoked", notAfter },
    {
      certificateId: "active",
      commonName: "new.acme.com",
      status: "active",
      notAfter: "2099-01-01T00:00:00.000Z"
    }
  ]);
  expect(host.textContent).toContain("old.acme.comRevoked");
  expect(host.textContent).toContain("new.acme.comHealthy");
});

it("leads the AWS service with the AWS logo", () => {
  show(PkiInstallationLocationType.Cloud, {
    kind: PkiCloudLocationKind.AwsResource,
    awsService: "apigateway"
  });
  const logo = host.querySelector("img");
  expect(logo?.getAttribute("src")).toContain("Amazon Web Services");
  expect(logo?.parentElement?.parentElement?.textContent).toBe("API Gateway");
});

it.each([undefined, "unknown"])("shows no service for an AWS resource saved with %s", (service) => {
  show(PkiInstallationLocationType.Cloud, {
    kind: PkiCloudLocationKind.AwsResource,
    awsService: service
  });
  expect(host.textContent).toContain("TypeAWS resourceService-ARN");
  expect(host.querySelector("img")).toBeNull();
});
