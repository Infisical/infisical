// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createNotification } from "@app/components/notifications";
import { apiRequest } from "@app/config/request";
import { PkiInstallationLocationType, PkiKeystoreStatus } from "@app/hooks/api/pkiDiscovery/types";

import { InstallationDetailsByIDPage } from "../InstallationDetailsByIDPage/InstallationDetailsByIDPage";
import { InstallationsTab } from "./installations-tab";

const warned = vi.hoisted(() => vi.fn());

vi.mock("@app/config/request", () => ({
  apiRequest: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }
}));
vi.mock("@app/components/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@app/components/PageTitle", () => ({ PageTitle: () => null }));
vi.mock("../../access/toast", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  warned
}));
vi.mock("../../data/adapters", async () => {
  const { pkiDiscoveryLive } = await import("../../data/pki-discovery/live");
  return { useV4Adapter: () => pkiDiscoveryLive };
});
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ orgId: "org-1", installationId: "store-1" })
}));
vi.mock("../components/certificate", () => ({
  useCertManagerProjectId: () => ({ projectId: "project-1", isPending: false })
}));
vi.mock("./discovery-shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDiscoveryAccess: () => ({
    isPending: false,
    discovery: () => true,
    installations: () => true,
    canRescan: true
  })
}));
vi.mock("../../components/use-page-size", () => ({
  usePageSize: () => [25, vi.fn(), () => false]
}));
vi.mock("../../links", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGo: () => ({ link: (href: string) => ({ href }) })
}));

const INSTALLATIONS = "/api/v1/cert-manager/installations";
const MINUTE_MS = 60_000;
const BEFORE = "2026-12-22T10:00:00.000Z";
const AFTER = "2026-12-22T11:00:00.000Z";

const server = {
  rescans: 0,
  lastCheckedAt: BEFORE,
  status: PkiKeystoreStatus.Locked,
  isListed: true,
  isDeleted: false,
  isForbidden: false,
  isRouteMissing: false,
  reads: { audited: 0, rescanState: 0 }
};

const keystore = () => ({
  id: "store-1",
  projectId: "project-1",
  name: "payments-keystore",
  locationType: PkiInstallationLocationType.Keystore,
  locationDetails: { filePath: "/opt/keystore.p12" },
  metadata: { keystoreStatus: server.status, lastCheckedAt: server.lastCheckedAt },
  certificates: [],
  certificateNames: [],
  certificatesCount: 0,
  lastSeenAt: BEFORE,
  createdAt: BEFORE
});

const refused = (status: number, error: string) =>
  new AxiosError("Refused", "ERR_BAD_REQUEST", undefined, undefined, {
    data: { message: "Refused", error },
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() }
  } as AxiosResponse);

const answer = (url: string) => {
  const path = url.split("?")[0];
  if (path.endsWith("/rescan-state")) {
    server.reads.rescanState += 1;
    // What the server's not-found handler answers for a path it has no route for.
    if (server.isRouteMissing) throw refused(404, "Not Found");
    if (server.isDeleted) throw refused(404, "NotFound");
    if (server.isForbidden) throw refused(403, "PermissionDenied");
    return { isRescanInFlight: server.rescans > 0, lastCheckedAt: server.lastCheckedAt };
  }
  server.reads.audited += 1;
  if (path === INSTALLATIONS) {
    const rows = server.isListed && !server.isDeleted ? [keystore()] : [];
    return { installations: rows, totalCount: rows.length };
  }
  if (server.isDeleted) throw refused(404, "NotFound");
  return keystore();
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
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: Promise.resolve(), addEventListener: vi.fn(), removeEventListener: vi.fn() }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  warned.mockReset();
  vi.mocked(createNotification).mockReset();
  Object.assign(server, {
    rescans: 0,
    lastCheckedAt: BEFORE,
    status: PkiKeystoreStatus.Locked,
    isListed: true,
    isDeleted: false,
    isForbidden: false,
    isRouteMissing: false,
    reads: { audited: 0, rescanState: 0 }
  });
  vi.mocked(apiRequest.get).mockImplementation(async (url: string) => ({ data: answer(url) }));
  vi.mocked(apiRequest.patch).mockImplementation(async () => {
    server.rescans += 1;
    return { data: { ...keystore(), isRescanQueued: true } };
  });
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => React.act(() => vi.advanceTimersByTimeAsync(ms));

const openMenu = {
  "installations list": () =>
    host
      .querySelector("tbody tr")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
  "installation page": () => {
    const more = [...host.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("More")
    )!;
    more.focus();
    more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  }
};

const submitPassword = async (page: keyof typeof openMenu) => {
  await React.act(async () => openMenu[page]());
  await pass(500);
  const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((entry) =>
    /(Set|Change) password/.test(entry.textContent ?? "")
  );
  expect(item, "Missing Set password").toBeDefined();
  await React.act(async () => item!.click());
  await pass(500);
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    "#pki-keystore-password input, #pki-keystore-password textarea"
  )!;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, "pw");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await React.act(async () =>
    document.querySelector<HTMLFormElement>("#pki-keystore-password")!.requestSubmit()
  );
  await pass(500);
  expect(apiRequest.patch).toHaveBeenCalled();
};

const savePassword = async (page: keyof typeof openMenu) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } }
  });
  await React.act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          {page === "installations list" ? (
            <InstallationsTab orgId="org-1" projectId="project-1" />
          ) : (
            <InstallationDetailsByIDPage />
          )}
        </TooltipProvider>
      </QueryClientProvider>
    )
  );
  await pass(500);
  await submitPassword(page);
};

describe.each(["installations list", "installation page"] as const)(
  "a rescan started from the %s",
  (page) => {
    it("reads the installation again once, when it finishes", async () => {
      await savePassword(page);
      const afterSave = server.reads.audited;
      await pass(MINUTE_MS);
      expect(server.reads.audited).toBe(afterSave);
      expect(server.reads.rescanState).toBeGreaterThan(10);
      expect(host.textContent).toContain("Locked");

      server.rescans = 0;
      server.lastCheckedAt = AFTER;
      server.status = PkiKeystoreStatus.PasswordFailed;
      await pass(4000);
      expect(host.textContent).toContain("Password failed");
      const polls = server.reads.rescanState;
      await pass(10 * MINUTE_MS);
      expect(server.reads).toEqual({ audited: afterSave + 1, rescanState: polls });
      expect(warned).not.toHaveBeenCalled();
    });

    it("keeps waiting when an earlier rescan or a job's scan checks the installation meanwhile", async () => {
      await savePassword(page);
      await pass(1000);
      await submitPassword(page);
      const afterSave = server.reads.audited;

      server.rescans = 1;
      server.lastCheckedAt = AFTER;
      server.status = PkiKeystoreStatus.PasswordFailed;
      await pass(10_000);
      expect(server.reads.audited).toBe(afterSave);

      server.rescans = 0;
      server.status = PkiKeystoreStatus.Readable;
      await pass(4000);
      expect(server.reads.audited).toBe(afterSave + 1);
      expect(host.textContent).not.toContain("Password failed");
      expect(warned).not.toHaveBeenCalled();
    });

    it("says that the rescan stopped when it ends without saving a result", async () => {
      await savePassword(page);
      const afterSave = server.reads.audited;
      server.rescans = 0;
      await pass(4000);

      expect(warned.mock.calls).toEqual([
        [
          "The rescan of payments-keystore stopped before it finished",
          "Save the password again or run its discovery job."
        ]
      ]);
      const polls = server.reads.rescanState;
      await pass(10 * MINUTE_MS);
      expect(server.reads).toEqual({ audited: afterSave + 1, rescanState: polls });
      expect(warned).toHaveBeenCalledTimes(1);
    });

    it("says so about the last of two saves, whatever the first one's rescan saved", async () => {
      await savePassword(page);
      await pass(1000);
      server.lastCheckedAt = AFTER;
      server.status = PkiKeystoreStatus.PasswordFailed;
      await submitPassword(page);
      server.rescans = 0;
      await pass(4000);

      expect(warned.mock.calls.map(([title]) => title)).toEqual([
        "The rescan of payments-keystore stopped before it finished"
      ]);
    });

    it("says so and waits for nothing when the save couldn't start a rescan", async () => {
      vi.mocked(apiRequest.patch).mockImplementation(async () => ({
        data: { ...keystore(), isRescanQueued: false }
      }));
      await savePassword(page);
      await pass(10 * MINUTE_MS);

      expect(server.reads.rescanState).toBe(0);
      expect(warned).not.toHaveBeenCalled();
      expect(
        vi.mocked(createNotification).mock.calls.map(([{ type, text }]) => [type, text])
      ).toEqual([
        [
          "warning",
          "The password was saved, but this file couldn't be rescanned. Save the password again or run its discovery job."
        ]
      ]);
    });

    it("stops after two minutes and says that the result isn't in", async () => {
      await savePassword(page);
      const afterSave = server.reads.audited;
      server.isListed = false;
      await pass(3 * MINUTE_MS);
      const polls = server.reads.rescanState;
      expect(polls).toBeGreaterThan(30);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0][0]).toBe("The rescan of payments-keystore hasn't finished");
      await pass(60 * MINUTE_MS);
      expect(server.reads).toEqual({ audited: afterSave, rescanState: polls });
      expect(warned).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["the installation is deleted", "isDeleted"],
      ["access to the installation is lost", "isForbidden"]
    ] as const)("stops when %s, without a warning", async (_case, change) => {
      await savePassword(page);
      server[change] = true;
      await pass(4000);
      const polls = server.reads.rescanState;
      await pass(10 * MINUTE_MS);
      expect(server.reads.rescanState).toBe(polls);
      expect(warned).not.toHaveBeenCalled();
    });

    it("keeps waiting when a pod of the previous release answers, which has no such route", async () => {
      await savePassword(page);
      const afterSave = server.reads.audited;
      server.isRouteMissing = true;
      await pass(10_000);
      expect(server.reads.audited).toBe(afterSave);

      server.isRouteMissing = false;
      server.rescans = 0;
      server.lastCheckedAt = AFTER;
      server.status = PkiKeystoreStatus.PasswordFailed;
      await pass(4000);
      expect(host.textContent).toContain("Password failed");
      expect(server.reads.audited).toBe(afterSave + 1);
      expect(warned).not.toHaveBeenCalled();
    });

    it("stops when the page is left", async () => {
      await savePassword(page);
      React.act(() => root.render(null));
      const polls = server.reads.rescanState;
      await pass(10 * MINUTE_MS);
      expect(server.reads.rescanState).toBe(polls);
      expect(warned).not.toHaveBeenCalled();
    });
  }
);
