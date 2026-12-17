import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";

import { decryptJson, decryptText, encryptJson, encryptText } from "./connection-cipher";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

describe("connection cipher", () => {
  test("round-trips JSON and text", async () => {
    const { kmsDataKeyService } = new FakeKmsCore();
    const scope = { orgId: "org-1", projectId: "proj-1" };

    const json = await encryptJson(kmsDataKeyService, scope, { apiKey: "k", nested: { n: 1 } });
    const text = await encryptText(kmsDataKeyService, scope, "rotation failed");

    expect(await decryptJson(kmsDataKeyService, scope, json)).toEqual({ apiKey: "k", nested: { n: 1 } });
    expect(await decryptText(kmsDataKeyService, scope, text)).toBe("rotation failed");
  });

  test("encrypts a project connection with its project's key and an org connection with its org's", async () => {
    const { kmsDataKeyService } = new FakeKmsCore();
    const projectKey = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: "proj-1"
    });
    const orgKey = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: "org-1"
    });

    const inProject = await encryptText(kmsDataKeyService, { orgId: "org-1", projectId: "proj-1" }, "a");
    const inOrg = await encryptText(kmsDataKeyService, { orgId: "org-1", projectId: null }, "b");

    expect(projectKey.decryptor({ cipherTextBlob: inProject }).toString()).toBe("a");
    expect(orgKey.decryptor({ cipherTextBlob: inOrg }).toString()).toBe("b");
    expect(() => orgKey.decryptor({ cipherTextBlob: inProject })).toThrow();
  });
});
