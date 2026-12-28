import { KmsAzureCredentialType } from "@app/ee/services/external-kms/providers/model";
import { getConfig } from "@app/lib/config/env";

import { defaultExternalKmsProviders, standaloneExternalKmsProviders } from "./providers";

const plain = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const safe = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: plain
}));
vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  safeRequest: safe
}));

const VAULT = "https://my-vault.vault.azure.net";
const KEY_URL = `${VAULT}/keys/infisical-kms`;
const SIGN_IN_URL = "https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/oauth2/v2.0/token";

const inputs = {
  credential: {
    type: KmsAzureCredentialType.ClientSecret,
    data: {
      tenantId: "11111111-2222-4333-8444-555555555555",
      clientId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      clientSecret: "client-secret-value"
    }
  },
  vaultBaseUrl: VAULT,
  keyName: "infisical-kms"
};

// A vault whose "wrapping" hands the value back, which is all a transport check needs.
const answerAsVault = (url: string, body: unknown) => {
  const { value } = body as { value: string };
  if (url === `${KEY_URL}/wrapkey`) return { data: { kid: `${KEY_URL}/0123456789abcdef`, value } };
  if (url === `${KEY_URL}/0123456789abcdef/unwrapkey`) return { data: { value } };
  throw new Error(`Unexpected vault call: ${url}`);
};

const keyBundle = { data: { key: { kty: "RSA", key_ops: ["wrapKey", "unwrapKey"] }, attributes: { enabled: true } } };

const urlsOf = (calls: unknown[][]) => calls.map(([url]) => url);

beforeEach(() => {
  [plain.get, plain.post, safe.get, safe.post].forEach((mock) => mock.mockReset());
  plain.get.mockResolvedValue(keyBundle);
  safe.get.mockResolvedValue(keyBundle);
  plain.post.mockImplementation(async (url: string, body: unknown) =>
    url === SIGN_IN_URL ? { data: { access_token: "access-token", expires_in: 3600 } } : answerAsVault(url, body)
  );
  safe.post.mockImplementation(async (url: string, body: unknown) => answerAsVault(url, body));
});

describe.each([
  ["defaultExternalKmsProviders", () => defaultExternalKmsProviders({ allowPrivateVaultAddresses: false })],
  ["standaloneExternalKmsProviders", () => standaloneExternalKmsProviders()]
])("%s", (_, build) => {
  test("should offer AWS, GCP and Azure", () => {
    // Action
    const providers = build();

    // Assert
    expect(Object.keys(providers).sort()).toEqual(["aws", "azure", "gcp"]);
  });

  test("should sign in to Entra once for two Azure clients of the same set", async () => {
    // Setup
    const providers = build();
    const first = await providers.azure({ inputs, kmsId: "kms-1" });
    const second = await providers.azure({ inputs, kmsId: "kms-1" });

    // Action
    const { encryptedBlob } = await first.encrypt(Buffer.from("data key"));
    const { data } = await second.decrypt(encryptedBlob);

    // Assert
    expect(data.toString()).toBe("data key");
    expect(urlsOf(plain.post.mock.calls).filter((url) => url === SIGN_IN_URL)).toHaveLength(1);
  });
});

describe("standaloneExternalKmsProviders", () => {
  test("should call the vault with the plain client when the environment config was never loaded", async () => {
    // Setup
    expect(getConfig()).toBeUndefined();
    const client = await standaloneExternalKmsProviders().azure({ inputs, kmsId: "kms-1" });

    // Action
    const valid = await client.validateConnection();
    const { encryptedBlob } = await client.encrypt(Buffer.from("data key"));
    const { data } = await client.decrypt(encryptedBlob);

    // Assert
    expect([valid, data.toString()]).toEqual([true, "data key"]);
    expect(plain.get).toHaveBeenCalledWith(
      KEY_URL,
      expect.objectContaining({ headers: { Authorization: "Bearer access-token" } })
    );
    expect(urlsOf(plain.post.mock.calls)).toEqual(expect.arrayContaining([`${KEY_URL}/wrapkey`]));
    expect([safe.get, safe.post].map((mock) => mock.mock.calls.length)).toEqual([0, 0]);
  });
});

describe("defaultExternalKmsProviders", () => {
  test.each([
    ["allowed", true],
    ["refused", false]
  ])("should call the vault with the checked client, private addresses %s", async (_, allowPrivateIps) => {
    // Setup
    const providers = defaultExternalKmsProviders({ allowPrivateVaultAddresses: allowPrivateIps });
    const client = await providers.azure({ inputs });

    // Action
    await client.validateConnection();

    // Assert
    expect(safe.get.mock.calls).toEqual([[KEY_URL, expect.objectContaining({ allowPrivateIps })]]);
    expect(safe.post.mock.calls).toEqual([
      [`${KEY_URL}/wrapkey`, expect.anything(), expect.objectContaining({ allowPrivateIps })],
      [`${KEY_URL}/0123456789abcdef/unwrapkey`, expect.anything(), expect.objectContaining({ allowPrivateIps })]
    ]);
    expect([plain.get.mock.calls.length, urlsOf(plain.post.mock.calls)]).toEqual([0, [SIGN_IN_URL]]);
  });
});
