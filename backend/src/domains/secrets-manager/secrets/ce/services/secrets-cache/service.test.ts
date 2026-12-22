import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { SecretsReadCache } from "../../data-access/secrets-read-cache";
import { SecretsCacheService } from "./service";

describe("SecretsCacheService.clearAll", () => {
  test("should delete every cached secret read and no other key", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const service = new SecretsCacheService(new SecretsReadCache(keyStore));
    await keyStore.setItemWithExpiry("secret-manager:project-1:secrets_v2-dal-version", 60, "3");
    await keyStore.setItemWithExpiry("secret-manager:project-2:secrets", 60, "cached");
    await keyStore.setItemWithExpiry("identity-lockout:1", 60, "kept");

    // Action
    await service.clearAll();

    // Assert
    expect(await keyStore.getItem("secret-manager:project-1:secrets_v2-dal-version")).toBeNull();
    expect(await keyStore.getItem("secret-manager:project-2:secrets")).toBeNull();
    expect(await keyStore.getItem("identity-lockout:1")).toBe("kept");
  });
});
