import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ExternalKmsProvider } from "@app/hooks/api/kms/types";

import { orgSettingsLive } from "./live";

const api = vi.hoisted(() => ({ patch: vi.fn(async () => ({ data: {} })) }));

vi.mock("@app/config/request", () => ({ apiRequest: api }));
vi.mock("../../access/permissions", () => ({ useOrgId: () => "org" }));

const hookResult = <T,>(useHook: () => T): T => {
  const seen: T[] = [];
  const Probe = (): ReactNode => {
    seen.push(useHook());
    return null;
  };
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <Probe />
    </QueryClientProvider>
  );
  return seen[0];
};

beforeEach(() => {
  api.patch.mockClear();
});

describe("live external KMS update", () => {
  it.each(Object.values(ExternalKmsProvider))(
    "patches a %s KMS on that provider's route",
    async (provider) => {
      const update = hookResult(() => orgSettingsLive.useUpdateExternalKms());

      await update.mutateAsync({ kmsId: "kms-id", provider, name: "renamed" });

      expect(api.patch).toHaveBeenCalledTimes(1);
      expect(api.patch).toHaveBeenCalledWith(`/api/v1/external-kms/${provider}/kms-id`, {
        name: "renamed",
        description: undefined,
        configuration: undefined
      });
    }
  );
});
