// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders, AxiosResponse } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createNotification } from "@app/components/notifications";
import { apiRequest } from "@app/config/request";

import {
  useDeletePkiDiscovery,
  useTriggerPkiDiscoveryScan,
  useUpdatePkiDiscovery
} from "./mutations";
import { pkiDiscoveryKeys, useGetPkiDiscovery } from "./queries";
import { PkiDiscoveryScanStatus, type TListPkiDiscoveriesResponse, TPkiDiscovery } from "./types";

vi.mock("@app/config/request", () => ({
  apiRequest: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }
}));
vi.mock("@app/components/notifications", () => ({ createNotification: vi.fn() }));

const PROJECT_SCAN_REFUSAL =
  "Another scan is already running in this project. Only one concurrent scan per project is allowed.";

const refusal = (status: number, message = "refused") =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    data: { message },
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() }
  } as AxiosResponse);

const job = (id: string, extra: Partial<TPkiDiscovery> = {}) =>
  ({
    id,
    projectId: "project-1",
    name: id,
    editVersion: "v1",
    lastScanStatus: PkiDiscoveryScanStatus.Completed,
    scanInFlight: false,
    projectScanInFlight: false,
    ...extra
  }) as TPkiDiscovery;

const listKey = pkiDiscoveryKeys.listWithOpts({ projectId: "project-1", offset: 0, limit: 25 });

const mountHook = async <T,>(queryClient: QueryClient, useHook: () => T) => {
  const hook: { current?: T } = {};
  const Probe = () => {
    hook.current = useHook();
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
  return { hook, unmount: () => root.unmount() };
};

const updateRefusedWith = async (status: number) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(pkiDiscoveryKeys.list("project-1"), []);
  queryClient.setQueryData(pkiDiscoveryKeys.discovery("job-1"), {});
  vi.mocked(apiRequest.patch).mockRejectedValueOnce(refusal(status));
  const { hook, unmount } = await mountHook(queryClient, useUpdatePkiDiscovery);
  await act(async () => {
    await hook.current
      ?.mutateAsync({ discoveryId: "job-1", name: "renamed" })
      .catch(() => undefined);
  });
  unmount();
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

  it("refetches the job after a 404 so the page shows that it's gone", async () => {
    expect(await updateRefusedWith(404)).toEqual({ list: true, detail: true });
  });

  it("keeps cached data after any other refusal", async () => {
    expect(await updateRefusedWith(403)).toEqual({ list: false, detail: false });
  });

  it("writes the saved job into the job and list caches, so reopening Edit at once sends the new editVersion", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(pkiDiscoveryKeys.discovery("job-1"), job("job-1"));
    queryClient.setQueryData<TListPkiDiscoveriesResponse>(listKey, {
      discoveries: [job("job-1"), job("job-2")],
      totalCount: 2
    });
    vi.mocked(apiRequest.patch).mockResolvedValueOnce({
      data: job("job-1", { name: "renamed", editVersion: "v2", connections: [] })
    });
    const { hook, unmount } = await mountHook(queryClient, useUpdatePkiDiscovery);
    await act(async () => {
      await hook.current?.mutateAsync({ discoveryId: "job-1", name: "renamed" });
    });
    unmount();

    expect(
      queryClient.getQueryData<TPkiDiscovery>(pkiDiscoveryKeys.discovery("job-1"))?.editVersion
    ).toBe("v2");
    expect(
      queryClient
        .getQueryData<TListPkiDiscoveriesResponse>(listKey)
        ?.discoveries.map(({ id, editVersion }) => [id, editVersion])
    ).toEqual([
      ["job-1", "v2"],
      ["job-2", "v1"]
    ]);
  });
});

describe("useDeletePkiDiscovery", () => {
  afterEach(() => vi.clearAllMocks());

  const deleteWith = async (respond: () => void) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(pkiDiscoveryKeys.list("project-1"), []);
    let detailFetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: pkiDiscoveryKeys.discovery("job-1"),
      queryFn: async () => {
        detailFetches += 1;
        return job("job-1");
      }
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeDefined());
    respond();
    const { hook, unmount } = await mountHook(queryClient, useDeletePkiDiscovery);
    await act(async () => {
      await hook.current?.mutateAsync({ discoveryId: "job-1" }).catch(() => undefined);
    });
    unmount();
    unsubscribe();
    return {
      list: queryClient.getQueryState(pkiDiscoveryKeys.list("project-1"))?.isInvalidated,
      detailFetches
    };
  };

  it("refetches the job and the lists after a 404", async () => {
    expect(
      await deleteWith(() => vi.mocked(apiRequest.delete).mockRejectedValueOnce(refusal(404)))
    ).toEqual({ list: true, detailFetches: 2 });
  });

  it("keeps cached data after any other refusal", async () => {
    expect(
      await deleteWith(() => vi.mocked(apiRequest.delete).mockRejectedValueOnce(refusal(403)))
    ).toEqual({ list: false, detailFetches: 1 });
  });

  it("doesn't refetch the job it just deleted, so its page can't turn into not found on the way out", async () => {
    expect(
      await deleteWith(() =>
        vi.mocked(apiRequest.delete).mockResolvedValueOnce({ data: job("job-1") })
      )
    ).toEqual({ list: true, detailFetches: 1 });
  });
});

describe("useGetPkiDiscovery polling", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const requestsAfterFailedPoll = async (error: AxiosError) => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(apiRequest.get).mockResolvedValueOnce({ data: job("job-1") });
    vi.mocked(apiRequest.get).mockRejectedValue(error);
    const { hook, unmount } = await mountHook(queryClient, () =>
      useGetPkiDiscovery({ discoveryId: "job-1" })
    );
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(hook.current?.error).toBe(error);
    expect(hook.current?.data?.id).toBe("job-1");
    const failedAt = vi.mocked(apiRequest.get).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    const later = vi.mocked(apiRequest.get).mock.calls.length - failedAt;
    unmount();
    vi.mocked(apiRequest.get).mockReset();
    return later;
  };

  it.each([404, 403])("stops once the job answers %i", async (status) => {
    expect(await requestsAfterFailedPoll(refusal(status))).toBe(0);
  });

  it("continues after a server error", async () => {
    expect(await requestsAfterFailedPoll(refusal(500))).toBeGreaterThan(0);
  });
});

describe("useTriggerPkiDiscoveryScan", () => {
  afterEach(() => vi.clearAllMocks());

  // Clicks Run scan twice in the same tick through a handler shaped like the pages' runScan, then settles the request.
  const doubleClick = async (settle: "queue" | "refuse") => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let answer: { resolve: (value: unknown) => void; reject: (error: unknown) => void } = {
      resolve: () => undefined,
      reject: () => undefined
    };
    vi.mocked(apiRequest.post).mockReturnValueOnce(
      new Promise((resolve, reject) => {
        answer = { resolve, reject };
      })
    );
    const failureToasts = vi.fn();

    const { hook, unmount } = await mountHook(queryClient, useTriggerPkiDiscoveryScan);
    const runScan = async () => {
      try {
        await hook.current?.mutateAsync({ discoveryId: "job-1", projectId: "project-1" });
      } catch {
        failureToasts();
      }
    };
    let clicks: Promise<void>[] = [];
    await act(async () => {
      clicks = [runScan(), runScan()];
    });
    await act(async () => {
      if (settle === "queue") answer.resolve({ data: { message: "Scan queued successfully" } });
      else answer.reject(refusal(400, PROJECT_SCAN_REFUSAL));
      await Promise.all(clicks);
    });
    const successToasts = vi
      .mocked(createNotification)
      .mock.calls.filter(([notification]) => notification.type === "success").length;
    return { hook, unmount, failureToasts: failureToasts.mock.calls.length, successToasts };
  };

  it("sends one request and toasts success once when Run scan is clicked twice before the first click settles", async () => {
    const { hook, unmount, failureToasts, successToasts } = await doubleClick("queue");

    expect(apiRequest.post).toHaveBeenCalledTimes(1);
    expect(successToasts).toBe(1);
    expect(failureToasts).toBe(0);

    vi.mocked(apiRequest.post).mockResolvedValueOnce({
      data: { message: "Scan queued successfully" }
    });
    await act(async () => {
      await hook.current?.mutateAsync({ discoveryId: "job-1", projectId: "project-1" });
    });
    expect(apiRequest.post).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("toasts the failure once when a double click's scan is refused", async () => {
    const { unmount, failureToasts } = await doubleClick("refuse");

    expect(apiRequest.post).toHaveBeenCalledTimes(1);
    expect(failureToasts).toBe(1);
    unmount();
  });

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

    const { hook, unmount } = await mountHook(queryClient, useTriggerPkiDiscoveryScan);
    let settled = false;
    let triggered: Promise<unknown> | undefined;
    await act(async () => {
      triggered = hook.current
        ?.mutateAsync({ discoveryId: "job-1", projectId: "project-1" })
        .then(() => {
          settled = true;
        });
    });
    await vi.waitFor(() => expect(listFetches).toBe(2));
    await vi.waitFor(() => expect(hook.current?.isPending).toBe(true));
    expect(settled).toBe(false);

    await act(async () => {
      showQueuedScan("Pending");
      await triggered;
    });
    expect(settled).toBe(true);
    expect(queryClient.getQueryData(pkiDiscoveryKeys.list("project-1"))).toBe("Pending");
    unsubscribe();
    unmount();
  });

  it("refetches the jobs list and the job when the server refuses, so Run scan shows the server's state", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let listFetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: listKey,
      queryFn: async () => {
        listFetches += 1;
        return { discoveries: [job("job-1")], totalCount: 1 };
      }
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(listFetches).toBe(1));
    queryClient.setQueryData(pkiDiscoveryKeys.discovery("job-1"), job("job-1"));
    vi.mocked(apiRequest.post).mockRejectedValueOnce(refusal(400, PROJECT_SCAN_REFUSAL));

    const { hook, unmount } = await mountHook(queryClient, useTriggerPkiDiscoveryScan);
    await act(async () => {
      await hook.current
        ?.mutateAsync({ discoveryId: "job-1", projectId: "project-1" })
        .catch(() => undefined);
    });

    expect(listFetches).toBe(2);
    expect(queryClient.getQueryState(pkiDiscoveryKeys.discovery("job-1"))?.isInvalidated).toBe(
      true
    );
    unsubscribe();
    unmount();
  });

  it("shows the queued scan, and keeps polling for it, when the refetch after a queued scan fails", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let listFetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: listKey,
      queryFn: async () => {
        listFetches += 1;
        if (listFetches > 1) throw new Error("Network Error");
        return { discoveries: [job("job-1"), job("job-2")], totalCount: 2 };
      }
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(listFetches).toBe(1));
    queryClient.setQueryData(pkiDiscoveryKeys.discovery("job-1"), job("job-1"));
    vi.mocked(apiRequest.post).mockResolvedValueOnce({
      data: { message: "Scan queued successfully" }
    });

    const { hook, unmount } = await mountHook(queryClient, useTriggerPkiDiscoveryScan);
    await act(async () => {
      await hook.current?.mutateAsync({ discoveryId: "job-1", projectId: "project-1" });
    });

    expect(listFetches).toBe(2);
    expect(
      queryClient
        .getQueryData<TListPkiDiscoveriesResponse>(listKey)
        ?.discoveries.map(({ id, scanInFlight, projectScanInFlight }) => [
          id,
          scanInFlight,
          projectScanInFlight
        ])
    ).toEqual([
      ["job-1", true, false],
      ["job-2", false, true]
    ]);
    expect(
      queryClient.getQueryData<TPkiDiscovery>(pkiDiscoveryKeys.discovery("job-1"))?.scanInFlight
    ).toBe(true);
    unsubscribe();
    unmount();
  });
});
