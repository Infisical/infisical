// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders, AxiosResponse } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiRequest } from "@app/config/request";

import { useTriggerPkiDiscoveryScan, useUpdatePkiDiscovery } from "./mutations";
import { pkiDiscoveryKeys } from "./queries";

vi.mock("@app/config/request", () => ({ apiRequest: { patch: vi.fn(), post: vi.fn() } }));
vi.mock("@app/components/notifications", () => ({ createNotification: vi.fn() }));

const refusal = (status: number) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    data: { message: "refused" },
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() }
  } as AxiosResponse);

const updateRefusedWith = async (status: number) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(pkiDiscoveryKeys.list("project-1"), []);
  queryClient.setQueryData(pkiDiscoveryKeys.discovery("job-1"), {});
  vi.mocked(apiRequest.patch).mockRejectedValueOnce(refusal(status));
  let update: ReturnType<typeof useUpdatePkiDiscovery> | undefined;
  const Probe = () => {
    update = useUpdatePkiDiscovery();
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await update?.mutateAsync({ discoveryId: "job-1", name: "renamed" }).catch(() => undefined);
  });
  root.unmount();
  return {
    list: queryClient.getQueryState(pkiDiscoveryKeys.list("project-1"))?.isInvalidated,
    detail: queryClient.getQueryState(pkiDiscoveryKeys.discovery("job-1"))?.isInvalidated
  };
};

describe("useUpdatePkiDiscovery", () => {
  afterEach(() => vi.clearAllMocks());

  it("refetches the job after a 409 so the next edit starts from the saved job", async () => {
    expect(await updateRefusedWith(409)).toEqual({ list: true, detail: true });
  });

  it("keeps cached data after any other refusal", async () => {
    expect(await updateRefusedWith(403)).toEqual({ list: false, detail: false });
  });
});

describe("useTriggerPkiDiscoveryScan", () => {
  afterEach(() => vi.clearAllMocks());

  it("stays pending until the jobs list shows the queued scan, so a second click can't reach the server", async () => {
    const queryClient = new QueryClient();
    let showQueuedScan: (status: string) => void = () => undefined;
    const refetched = new Promise<string>((resolve) => {
      showQueuedScan = resolve;
    });
    let listFetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: pkiDiscoveryKeys.list("project-1"),
      queryFn: async () => {
        listFetches += 1;
        return listFetches === 1 ? "Completed" : refetched;
      }
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("Completed"));
    vi.mocked(apiRequest.post).mockResolvedValueOnce({
      data: { message: "Scan queued successfully" }
    });

    let trigger: ReturnType<typeof useTriggerPkiDiscoveryScan> | undefined;
    const Probe = () => {
      trigger = useTriggerPkiDiscoveryScan();
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>
      )
    );
    let settled = false;
    let triggered: Promise<unknown> | undefined;
    await act(async () => {
      triggered = trigger
        ?.mutateAsync({ discoveryId: "job-1", projectId: "project-1" })
        .then(() => {
          settled = true;
        });
    });
    await vi.waitFor(() => expect(listFetches).toBe(2));
    await vi.waitFor(() => expect(trigger?.isPending).toBe(true));
    expect(settled).toBe(false);

    await act(async () => {
      showQueuedScan("Pending");
      await triggered;
    });
    expect(settled).toBe(true);
    expect(queryClient.getQueryData(pkiDiscoveryKeys.list("project-1"))).toBe("Pending");
    unsubscribe();
    root.unmount();
  });
});
