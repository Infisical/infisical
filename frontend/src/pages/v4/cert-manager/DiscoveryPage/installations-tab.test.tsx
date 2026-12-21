// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { InstallationsTab } from "./installations-tab";

const state = vi.hoisted(() => ({
  total: undefined as number | undefined,
  offsets: [] as number[]
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useInstallations: ({ offset }: { offset: number }) => {
      state.offsets.push(offset);
      return {
        data:
          state.total === undefined ? undefined : { installations: [], totalCount: state.total },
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
