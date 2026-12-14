import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";

import { AuthorizationCode } from "../models/authorization-code";
import { AuthorizationCodeCache } from "./authorization-code-cache";

const legacyPayload = {
  clientId: "oauth_client_1",
  orgId: "org-1",
  userId: "user-1",
  authMethod: AuthMethod.EMAIL,
  issuingRootOrgId: "org-1",
  isMfaVerified: true,
  mfaMethod: MfaMethod.TOTP,
  tokenVersionId: "session-1",
  redirectUri: "https://app.example.com/callback",
  codeChallenge: "challenge",
  codeChallengeMethod: "S256",
  scopes: ["secrets:read"],
  resource: "https://app.example.com/api/mcp"
};

describe("AuthorizationCodeCache", () => {
  test("should read an entry the previous release wrote", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.OauthAuthorizationCode("abc"),
      600,
      JSON.stringify(legacyPayload)
    );

    // Action
    const code = await new AuthorizationCodeCache(keyStore).consume("abc");

    // Assert
    expect(code?.toJSON()).toEqual(legacyPayload);
    expect(code?.code).toBe("abc");
  });

  test("should write an entry with the same key, field names and values", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const code = AuthorizationCode.issue({ ...legacyPayload, codeChallengeMethod: "S256" });

    // Action
    await new AuthorizationCodeCache(keyStore).put(code);

    // Assert
    const raw = await keyStore.getItem(KeyStorePrefixes.OauthAuthorizationCode(code.code));
    expect(JSON.parse(raw as string)).toEqual(legacyPayload);
  });

  test("should expire an entry after the TTL the previous release used", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const code = AuthorizationCode.issue({ ...legacyPayload, codeChallengeMethod: "S256" });

    // Action
    await new AuthorizationCodeCache(keyStore).put(code);

    // Assert
    expect(KeyStoreTtls.OauthAuthorizationCodeInSeconds).toBe(600);
    expect(await keyStore.ttl(KeyStorePrefixes.OauthAuthorizationCode(code.code))).toBe(600);
  });

  test("should hand a code out once", async () => {
    // Setup
    const cache = new AuthorizationCodeCache(new InMemoryKeyStore());
    const code = AuthorizationCode.issue({ ...legacyPayload, codeChallengeMethod: "S256" });
    await cache.put(code);

    // Action
    const first = await cache.consume(code.code);
    const second = await cache.consume(code.code);

    // Assert
    expect(first?.userId).toBe("user-1");
    expect(second).toBeNull();
  });

  test("should find nothing for an unknown code", async () => {
    // Setup
    const cache = new AuthorizationCodeCache(new InMemoryKeyStore());

    // Action
    const code = await cache.consume(randomUUID());

    // Assert
    expect(code).toBeNull();
  });

  test("should spend a code even when its entry is malformed", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const key = KeyStorePrefixes.OauthAuthorizationCode("bad");
    await keyStore.setItemWithExpiry(key, 600, JSON.stringify({ clientId: 1 }));

    // Action
    const consume = new AuthorizationCodeCache(keyStore).consume("bad");

    // Assert
    await expect(consume).rejects.toThrow();
    expect(await keyStore.getItem(key)).toBeNull();
  });
});
