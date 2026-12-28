import { RuleViolationError } from "@app/domains/lib/errors";

import { AzureAccessTokenCache } from "./azure-access-token-cache";
import { AzureKmsClient } from "./azure-kms-client";

const { tokenEndpoint } = vi.hoisted(() => ({ tokenEndpoint: vi.fn() }));

// The schema refuses these hosts first, so it is taken out of the way: this file is about the check the client
// makes for itself, which is what keeps the access token from a host the schema one day lets through.
vi.mock("@app/ee/services/external-kms/providers/model", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/ee/services/external-kms/providers/model")>()),
  ExternalKmsAzureSchema: { parseAsync: async (inputs: unknown) => inputs, parse: (inputs: unknown) => inputs }
}));
vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { post: tokenEndpoint }
}));
vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const inputsFor = (vaultBaseUrl: string) => ({
  credential: {
    type: "client-secret",
    data: {
      tenantId: "8f2b6c1e-3d4a-4b5c-9e6f-7a8b9c0d1e2f",
      clientId: "1c9d4e7a-52b3-4f60-8a1d-6e5f4c3b2a10",
      clientSecret: "Abc8Q.fake-client_secret-Value.x9Zt4"
    }
  },
  vaultBaseUrl,
  keyName: "project-wrapping-key"
});

const setup = () => {
  tokenEndpoint.mockReset();
  const vault = { get: vi.fn(), post: vi.fn() };
  const create = (vaultBaseUrl: string) =>
    AzureKmsClient.create({ inputs: inputsFor(vaultBaseUrl), tokenCache: new AzureAccessTokenCache(), vault });
  return { vault, create };
};

describe("AzureKmsClient.create, with a schema that lets every vault base URL through", () => {
  test.each([
    ["a host that only starts like a Key Vault", "https://x.vault.azure.net.evil.com"],
    ["an IP address", "https://10.0.0.4"],
    ["a Managed HSM", "https://contoso-hsm.managedhsm.azure.net"],
    ["a Key Vault over plain HTTP", "http://contoso-prod.vault.azure.net"]
  ])("should refuse %s before anything is sent", async (_name, vaultBaseUrl) => {
    // Setup
    const { vault, create } = setup();

    // Action
    const result = create(vaultBaseUrl);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Vault base URL must be an Azure Key Vault URL.");
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect([vault.get, vault.post].map((call) => call.mock.calls.length)).toEqual([0, 0]);
  });

  test("should build a client for a Key Vault host", async () => {
    // Setup
    const { create } = setup();

    // Action
    const client = await create("https://contoso-prod.vault.azure.net");

    // Assert
    expect(client).toBeInstanceOf(AzureKmsClient);
  });
});
