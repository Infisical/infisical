// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayCapability } from "@app/hooks/api/gateways-v2/types";
import { PkiDiscoveryType, type TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

import { jobDraft } from "./job-form";
import { DiscoveryJobSheet, ReviewStep } from "./job-sheet";

type Connection = {
  id: string;
  name: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
};

const state = vi.hoisted(() => ({
  gateways: { data: undefined as unknown, isPending: true, error: null as unknown },
  pools: { data: undefined as unknown, isPending: false, error: null as unknown },
  connections: [] as unknown[],
  onCreated: undefined as unknown
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useGateways: () => state.gateways,
    usePools: () => state.pools,
    useHostConnections: () => ({ connections: state.connections, isPending: false, error: null }),
    useCreateDiscovery: () => ({ mutateAsync: vi.fn() }),
    useUpdateDiscovery: () => ({ mutateAsync: vi.fn() }),
    useDiscovery: () => ({ refetch: vi.fn() })
  })
}));

vi.mock("../../components/connection-create-action", () => ({
  useConnectionCreateAction: (_: string, options: { onCreated: unknown }) => {
    state.onCreated = options.onCreated;
    return { footer: null, sheet: null, created: [] };
  }
}));

const direct: Connection = { id: "c-direct", name: "direct-ssh", gatewayId: "gw-1" };
const pooled: Connection = { id: "c-pool", name: "pool-ssh", gatewayPoolId: "pool-1" };
const bare: Connection = { id: "c-bare", name: "bare-ssh" };
const saved: Connection = { id: "c-saved", name: "saved-ssh", gatewayPoolId: "pool-1" };

const capable = [{ id: "gw-1", capabilities: { [GatewayCapability.CertificateScan]: true } }];
const outdated = [{ id: "gw-1", capabilities: {} }];
const forbidden = new AxiosError("Forbidden", "ERR_BAD_REQUEST", undefined, undefined, {
  status: 403,
  statusText: "",
  data: {},
  headers: {},
  config: { headers: new AxiosHeaders() }
} as AxiosResponse);

const LOADING = { data: undefined, isPending: true, error: null };
const loaded = (data: unknown) => ({ data, isPending: false, error: null });
const failed = (error: unknown) => ({ data: undefined, isPending: false, error });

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
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  Element.prototype.scrollIntoView = vi.fn();
  state.connections = [direct, pooled, bare, saved];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const renderHosts = (gateways: typeof state.gateways, selected: Connection = saved) => {
  state.gateways = gateways;
  const discovery = {
    id: "job-1",
    name: "linux-job",
    editVersion: "1",
    discoveryType: PkiDiscoveryType.LinuxServer,
    targetConfig: { connectionIds: [selected.id] },
    connections: [{ id: selected.id, name: selected.name }]
  } as unknown as TPkiDiscovery;
  React.act(() =>
    root.render(
      <TooltipProvider>
        <DiscoveryJobSheet open projectId="project-1" discovery={discovery} onClose={vi.fn()} />
      </TooltipProvider>
    )
  );
};

const openPicker = () => {
  const trigger = document.querySelector<HTMLElement>("[data-slot=multi-select]");
  if (!trigger) throw new Error("Missing the connections picker");
  React.act(() => trigger.click());
};
const option = (name: string) => {
  const found = [...document.querySelectorAll<HTMLElement>("[role=option]")].find((item) =>
    item.textContent?.includes(name)
  );
  if (!found) throw new Error(`Missing the ${name} option`);
  return found;
};
const chipRemove = (name: string) =>
  document.querySelector<HTMLButtonElement>(`[aria-label="Remove ${name}"]`);
const createInline = (connection: Connection) =>
  React.act(() => (state.onCreated as (created: Connection) => void)(connection));

describe("picking a host connection", () => {
  it.each([
    ["are loading", LOADING],
    ["can't be listed by this user", failed(forbidden)],
    ["failed to load", failed(new AxiosError("Network Error"))],
    ["loaded and can scan", loaded(capable)],
    ["loaded without this one", loaded([])]
  ])("works when gateways %s", (_, gateways) => {
    renderHosts(gateways);
    openPicker();
    React.act(() => option("direct-ssh").click());
    expect(chipRemove("direct-ssh")).not.toBeNull();
    React.act(() => option("pool-ssh").click());
    expect(chipRemove("pool-ssh")).not.toBeNull();
    React.act(() => option("bare-ssh").click());
    expect(chipRemove("bare-ssh")).toBeNull();
    expect(option("bare-ssh").textContent).toContain("No gateway");
  });

  it("is blocked when the loaded gateway is too old", () => {
    renderHosts(loaded(outdated));
    openPicker();
    expect(option("direct-ssh").textContent).toContain("Update gateway");
    React.act(() => option("direct-ssh").click());
    expect(chipRemove("direct-ssh")).toBeNull();
  });

  it("leaves a selected connection removable when its gateway turns out to be too old", () => {
    renderHosts(LOADING, direct);
    renderHosts(loaded(outdated), direct);
    expect(document.body.textContent).toContain("Update the gateway on direct-ssh");
    React.act(() => chipRemove("direct-ssh")?.click());
    expect(chipRemove("direct-ssh")).toBeNull();
  });
});

describe("the gateway note on the field", () => {
  it("stays while a failed load is retried, and goes once the gateways load", () => {
    renderHosts(failed(forbidden));
    expect(document.body.textContent).toContain("don't have permission to view gateways");
    renderHosts(LOADING);
    expect(document.body.textContent).toContain("don't have permission to view gateways");
    renderHosts(loaded(capable));
    expect(document.body.textContent).not.toContain("don't have permission to view gateways");
  });
});

describe("a connection created in the sheet", () => {
  it.each([
    ["are loading", LOADING],
    ["can't be listed by this user", failed(forbidden)],
    ["failed to load", failed(new AxiosError("Network Error"))],
    ["loaded and can scan", loaded(capable)]
  ])("is selected when gateways %s", (_, gateways) => {
    renderHosts(gateways);
    createInline({ ...direct, id: "c-new", name: "new-ssh" });
    expect(chipRemove("new-ssh")).not.toBeNull();
  });

  it("is refused when its gateway is too old or it has none", () => {
    renderHosts(loaded(outdated));
    createInline({ ...direct, id: "c-new", name: "new-ssh" });
    expect(chipRemove("new-ssh")).toBeNull();
    expect(document.body.textContent).toContain("The gateway on new-ssh is too old");
    createInline({ ...bare, id: "c-new", name: "new-ssh" });
    expect(chipRemove("new-ssh")).toBeNull();
    expect(document.body.textContent).toContain("new-ssh has no gateway");
  });
});

describe("the review step's gateway", () => {
  const review = (
    gateways: typeof state.gateways,
    route: { gatewayId?: string; poolId?: string }
  ) => {
    state.gateways = gateways;
    state.pools = gateways;
    const draft = {
      ...jobDraft(PkiDiscoveryType.Network),
      gatewayId: route.gatewayId ?? null,
      gatewayPoolId: route.poolId ?? null
    };
    React.act(() =>
      root.render(
        <TooltipProvider>
          <ReviewStep draft={draft} />
        </TooltipProvider>
      )
    );
    return host.textContent;
  };

  it("says its name couldn't be loaded, also while the load is retried", () => {
    const route = { gatewayId: "gw-1" };
    expect(review(failed(forbidden), route)).toContain("A gateway (couldn't load its name)");
    expect(review(LOADING, route)).toContain("A gateway (couldn't load its name)");
    expect(review(loaded([{ id: "gw-1", name: "eu-gateway" }]), route)).toContain("eu-gateway");
  });

  it("says a pool's name couldn't be loaded", () => {
    expect(review(failed(forbidden), { poolId: "pool-1" })).toContain(
      "A gateway pool (couldn't load its name)"
    );
  });
});
