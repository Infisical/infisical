import { IdentityAuthMethod } from "@app/db/schemas";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { getIdentityActiveLockoutAuthMethods } from "./identity-fns";

const IDENTITY_ID = "6f7c1b6a-6e6f-4c0e-9f1a-2c2f5b8d9e01";
const INDEX_KEY = KeyStorePrefixes.IdentityLockoutIndex(IDENTITY_ID);

const makeKeyStore = () => ({
  getItem: vi.fn(),
  sortedSetRangeByScore: vi.fn().mockResolvedValue([]),
  getKeysByPattern: vi.fn()
});

describe("getIdentityActiveLockoutAuthMethods", () => {
  test("ranges the index by score and reports the methods it names", async () => {
    const keyStore = makeKeyStore();
    keyStore.sortedSetRangeByScore.mockResolvedValue([
      `${IdentityAuthMethod.UNIVERSAL_AUTH}:client-a`,
      `${IdentityAuthMethod.LDAP_AUTH}:alice`
    ]);

    await expect(getIdentityActiveLockoutAuthMethods(IDENTITY_ID, keyStore)).resolves.toEqual([
      IdentityAuthMethod.UNIVERSAL_AUTH,
      IdentityAuthMethod.LDAP_AUTH
    ]);

    const [key, min, max] = keyStore.sortedSetRangeByScore.mock.calls[0] as [string, number, string];
    expect(key).toBe(INDEX_KEY);
    expect(max).toBe("+inf");
    // Filtering by score is what makes a member that outlived its key harmless.
    expect(min).toBeGreaterThan(0);
  });

  test("reads no item keys at all", async () => {
    const keyStore = makeKeyStore();
    keyStore.sortedSetRangeByScore.mockResolvedValue([`${IdentityAuthMethod.LDAP_AUTH}:alice`]);

    await getIdentityActiveLockoutAuthMethods(IDENTITY_ID, keyStore);

    expect(keyStore.getItem).not.toHaveBeenCalled();
    expect(keyStore.getKeysByPattern).not.toHaveBeenCalled();
  });

  test("reports a method locked under several slugs once", async () => {
    const keyStore = makeKeyStore();
    keyStore.sortedSetRangeByScore.mockResolvedValue([
      `${IdentityAuthMethod.LDAP_AUTH}:alice`,
      `${IdentityAuthMethod.LDAP_AUTH}:bob`
    ]);

    await expect(getIdentityActiveLockoutAuthMethods(IDENTITY_ID, keyStore)).resolves.toEqual([
      IdentityAuthMethod.LDAP_AUTH
    ]);
  });

  test("returns an empty list for an identity with no index", async () => {
    await expect(getIdentityActiveLockoutAuthMethods(IDENTITY_ID, makeKeyStore())).resolves.toEqual([]);
  });

  test("ignores a member with no method separator", async () => {
    const keyStore = makeKeyStore();
    keyStore.sortedSetRangeByScore.mockResolvedValue(["malformed", `${IdentityAuthMethod.LDAP_AUTH}:alice`]);

    await expect(getIdentityActiveLockoutAuthMethods(IDENTITY_ID, keyStore)).resolves.toEqual([
      IdentityAuthMethod.LDAP_AUTH
    ]);
  });
});
