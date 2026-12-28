// @vitest-environment jsdom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";
import { agentVaultKeys } from "@app/hooks/api/agentVault/queries";

import { agentVaultResourcesLive } from "./live";

const get = vi.hoisted(() => vi.fn());
vi.mock("@app/config/request", () => ({ apiRequest: { get } }));
vi.mock("@app/context", () => ({ useOrganization: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ orgId: "org" }),
  useMatches: () => ""
}));

it.each([AgentVaultGrantTargetType.Service, AgentVaultGrantTargetType.AccessBundle])(
  "refreshes filtered counts and candidates when a %s grant expires on another page",
  async (type) => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = new QueryClient();
    const host = document.createElement("div");
    const root = createRoot(host);
    const target = { type, id: "target" };
    const services = agentVaultKeys.serviceList("org", "project", { search: "prod" });
    const bundles = agentVaultKeys.accessBundleList("org", "project", { search: "prod" });
    client.setQueryData(services, {});
    client.setQueryData(bundles, {});
    const params = { search: "agent", limit: 1 };
    let expired = false;
    get.mockImplementation(async (url: string) => {
      const available = url.endsWith("/available");
      return {
        data: available
          ? { members: expired ? [{ id: "returned" }] : [], totalCount: expired ? 1 : 0 }
          : { members: [{ id: "standing", expiresAt: null }], totalCount: expired ? 2 : 3 }
      };
    });
    const Lists = () => {
      const members = agentVaultResourcesLive.useGrantMembers("project", target, {
        ...params,
        offset: 1
      });
      const available = agentVaultResourcesLive.useAvailableGrantMembers(
        "project",
        target,
        params,
        true
      );
      return (
        <span>
          {members.data?.totalCount} / {available.data?.members[0]?.id ?? "none"}
        </span>
      );
    };
    try {
      await React.act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <Lists />
          </QueryClientProvider>
        )
      );
      await React.act(async () => vi.advanceTimersByTimeAsync(10));
      expect(host.textContent).toBe("3 / none");
      expect(client.getQueryState(services)?.isInvalidated).toBe(false);
      expect(client.getQueryState(bundles)?.isInvalidated).toBe(false);
      expired = true;
      await React.act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(host.textContent).toBe("2 / returned");
      expect(client.getQueryState(services)?.isInvalidated).toBe(true);
      expect(client.getQueryState(bundles)?.isInvalidated).toBe(
        type === AgentVaultGrantTargetType.AccessBundle
      );
    } finally {
      React.act(() => root.unmount());
      client.clear();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }
);
