import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAddExternalKms, useUpdateExternalKms } from "./mutations";
import { type AddExternalKmsType, ExternalKmsProvider } from "./types";

const api = vi.hoisted(() => ({
  post: vi.fn(async () => ({ data: {} })),
  patch: vi.fn(async () => ({ data: {} }))
}));

vi.mock("@app/config/request", () => ({ apiRequest: api }));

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

const azureInputs = {
  credential: {
    type: "client-secret",
    data: {
      tenantId: "7f1c2a40-5b6d-4e8f-9a01-2b3c4d5e6f70",
      clientId: "0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
      clientSecret: "secret-value"
    }
  },
  vaultBaseUrl: "https://acme-payments.vault.azure.net",
  keyName: "infisical-kms"
};

beforeEach(() => {
  api.post.mockClear();
  api.patch.mockClear();
});

describe("external KMS mutations", () => {
  it.each(Object.values(ExternalKmsProvider))(
    "creates a %s KMS on that provider's route",
    async (provider) => {
      const add = hookResult(() => useAddExternalKms("org"));

      await add.mutateAsync({
        name: "payments-kms",
        description: "",
        configuration: { type: provider, inputs: azureInputs }
      } as AddExternalKmsType);

      expect(api.post).toHaveBeenCalledWith(`/api/v1/external-kms/${provider}`, {
        name: "payments-kms",
        description: "",
        configuration: azureInputs
      });
    }
  );

  it("sends an Azure credential update without the vault or the key", async () => {
    const update = hookResult(() => useUpdateExternalKms("org", ExternalKmsProvider.Azure));
    const inputs = { credential: azureInputs.credential };

    await update.mutateAsync({
      kmsId: "kms-id",
      configuration: { type: ExternalKmsProvider.Azure, inputs } as never
    });

    expect(api.patch).toHaveBeenCalledWith("/api/v1/external-kms/azure/kms-id", {
      name: undefined,
      description: undefined,
      configuration: inputs
    });
  });
});
