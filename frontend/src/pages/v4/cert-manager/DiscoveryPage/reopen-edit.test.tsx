// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { apiRequest } from "@app/config/request";
import { useUpdatePkiDiscovery } from "@app/hooks/api/pkiDiscovery/mutations";
import { pkiDiscoveryKeys } from "@app/hooks/api/pkiDiscovery/queries";
import {
  PkiDiscoveryType,
  type TListPkiDiscoveriesResponse,
  type TPkiDiscovery
} from "@app/hooks/api/pkiDiscovery/types";

import { jobDraft, updateJobDto } from "./job-form";

vi.mock("@app/config/request", () => ({ apiRequest: { patch: vi.fn() } }));
vi.mock("@app/components/notifications", () => ({ createNotification: vi.fn() }));

const A = { id: "connection-a", name: "aws-a" };
const B = { id: "connection-b", name: "aws-b" };

const job = (extra: Partial<TPkiDiscovery>) =>
  ({
    id: "job-1",
    projectId: "project-1",
    name: "acm-job",
    discoveryType: PkiDiscoveryType.AwsAcm,
    ...extra
  }) as TPkiDiscovery;

const opened = job({
  editVersion: "v1",
  targetConfig: { connectionIds: [A.id], regions: ["us-east-1"] },
  connections: [A]
});
const saved = job({
  editVersion: "v2",
  targetConfig: { connectionIds: [B.id], regions: ["us-east-1"] }
});

const listKeys = [0, 25].map((offset) =>
  pkiDiscoveryKeys.listWithOpts({ projectId: "project-1", offset, limit: 25 })
);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
afterEach(() => vi.clearAllMocks());

/** Saves with the response given and returns every cached copy of the job an Edit could reopen from. */
const cachedAfterSave = async (response: TPkiDiscovery) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(pkiDiscoveryKeys.discovery("job-1"), opened);
  listKeys.forEach((key) =>
    queryClient.setQueryData<TListPkiDiscoveriesResponse>(key, {
      discoveries: [opened],
      totalCount: 1
    })
  );
  vi.mocked(apiRequest.patch).mockResolvedValueOnce({ data: response });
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
    await update?.mutateAsync({ discoveryId: "job-1" });
  });
  await act(async () => root.unmount());

  const cached = [
    queryClient.getQueryData<TPkiDiscovery>(pkiDiscoveryKeys.discovery("job-1")),
    ...listKeys.map(
      (key) => queryClient.getQueryData<TListPkiDiscoveriesResponse>(key)?.discoveries[0]
    )
  ];
  expect(queryClient.getQueryState(pkiDiscoveryKeys.discovery("job-1"))?.isInvalidated).toBe(true);
  return cached.map((entry) => {
    const draft = jobDraft(PkiDiscoveryType.AwsAcm, entry);
    return {
      editVersion: entry?.editVersion,
      shown: draft.connections.map(({ name }) => name),
      sent: updateJobDto(draft, "job-1").targetConfig?.connectionIds
    };
  });
};

it("shows and sends the connection just saved when Edit is reopened before the refetch lands", async () => {
  const reopened = { editVersion: "v2", shown: ["aws-b"], sent: [B.id] };
  expect(await cachedAfterSave({ ...saved, connections: [B] })).toEqual([
    reopened,
    reopened,
    reopened
  ]);
});

it("keeps the old editVersion when the response has no connections, so the old connection can't be saved over the new one", async () => {
  const reopened = { editVersion: "v1", shown: ["aws-a"], sent: [A.id] };
  expect(await cachedAfterSave(saved)).toEqual([reopened, reopened, reopened]);
});
