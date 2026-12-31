import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";

import { WebhookCredentialCipher } from "./webhook-credential-cipher";

const PROJECT_ID = "project-1";
const credentials = { token: "token", hookId: 1 };

describe("WebhookCredentialCipher", () => {
  test("should decrypt what it encrypted, with the project's key", async () => {
    // Setup
    const { kmsDataKeyService } = new FakeKmsCore();
    const cipher = await new WebhookCredentialCipher(kmsDataKeyService).forProject(PROJECT_ID);

    // Action
    const encrypted = cipher.encrypt(credentials);

    // Assert
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: PROJECT_ID
    });
    expect(JSON.parse(decryptor({ cipherTextBlob: encrypted }).toString())).toEqual(credentials);
    expect(cipher.decrypt(encrypted)).toEqual(credentials);
  });
});
