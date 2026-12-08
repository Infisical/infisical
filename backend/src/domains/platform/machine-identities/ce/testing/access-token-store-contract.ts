import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";

import { AccessToken } from "../models/access-token";
import { Identity } from "../models/identity";
import { TAccessTokenStore } from "../services/dependencies";
import { InMemoryAccessTokenStore } from "./in-memory-access-token-store";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

export type TAccessTokenStoreFixture = {
  accessTokenStore: TAccessTokenStore;
  // A token row needs an identity to point at.
  newIdentity: () => Promise<Identity>;
};

export const inMemoryAccessTokenStoreFixture = async (): Promise<TAccessTokenStoreFixture> => {
  const identityStore = new InMemoryIdentityStore();
  return {
    accessTokenStore: new InMemoryAccessTokenStore(identityStore),
    newIdentity: async () => {
      const identity = Identity.create({ name: `identity-${randomUUID()}`, orgId: randomUUID() });
      await identityStore.insert(identity);
      return identity;
    }
  };
};

const issue = (identityId: string, authMethod = IdentityAuthMethod.TOKEN_AUTH, name: string | null = "ci token") =>
  AccessToken.issue({
    identityId,
    authMethod,
    subOrganizationId: null,
    accessTokenTTL: 3600,
    accessTokenMaxTTL: 7200,
    accessTokenNumUsesLimit: 5,
    accessTokenPeriod: 0,
    name
  });

export const describeAccessTokenStoreContract = (name: string, setup: () => Promise<TAccessTokenStoreFixture>) => {
  describe(`AccessTokenStore contract: ${name}`, () => {
    test("should insert a token and find it with its identity's org and name", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const token = issue(identity.id);

      // Action
      await accessTokenStore.insert(token);
      const found = await accessTokenStore.findById(token.id);

      // Assert
      expect(found?.token.toJSON()).toEqual({
        ...token.toJSON(),
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
      expect(found?.identityOrgId).toBe(identity.orgId);
      expect(found?.identityName).toBe(identity.name);
    });

    test("should find nothing for an unknown token", async () => {
      // Setup
      const { accessTokenStore } = await setup();

      // Action
      const found = await accessTokenStore.findById(randomUUID());

      // Assert
      expect(found).toBeNull();
    });

    test("should find a token only under its own auth method, and only while live when asked", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const live = issue(identity.id);
      const revoked = issue(identity.id);
      revoked.revoke();
      await Promise.all([live, revoked].map((token) => accessTokenStore.insert(token)));

      // Action
      const found = await Promise.all([
        accessTokenStore.findForAuthMethod({ tokenId: live.id, authMethod: IdentityAuthMethod.TOKEN_AUTH }),
        accessTokenStore.findForAuthMethod({ tokenId: live.id, authMethod: IdentityAuthMethod.UNIVERSAL_AUTH }),
        accessTokenStore.findForAuthMethod({ tokenId: revoked.id, authMethod: IdentityAuthMethod.TOKEN_AUTH }),
        accessTokenStore.findForAuthMethod({
          tokenId: revoked.id,
          authMethod: IdentityAuthMethod.TOKEN_AUTH,
          activeOnly: true
        }),
        accessTokenStore.findForAuthMethod({ tokenId: "not-a-uuid", authMethod: IdentityAuthMethod.TOKEN_AUTH })
      ]);

      // Assert
      expect(found.map((token) => token?.id ?? null)).toEqual([live.id, null, revoked.id, null, null]);
    });

    test("should list the identity's tokens of the method, most recently updated first, a page at a time", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const issuedAt = (tokenName: string, secondsAgo: number) => {
        const at = new Date(Date.now() - secondsAgo * 1000);
        return AccessToken.restore({
          ...issue(identity.id, IdentityAuthMethod.TOKEN_AUTH, tokenName).toJSON(),
          createdAt: at,
          updatedAt: at
        });
      };
      const older = issuedAt("older", 60);
      const newer = issuedAt("newer", 30);
      await accessTokenStore.insert(older);
      await accessTokenStore.insert(newer);
      await accessTokenStore.insert(issue(identity.id, IdentityAuthMethod.UNIVERSAL_AUTH, null));
      older.rename("renamed");
      await accessTokenStore.update(older);

      // Action
      const firstPage = await accessTokenStore.listForAuthMethod({
        identityId: identity.id,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        offset: 0,
        limit: 1
      });
      const all = await accessTokenStore.listForAuthMethod({
        identityId: identity.id,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        offset: 0,
        limit: 10
      });

      // Assert
      expect(firstPage.map((token) => token.name)).toEqual(["renamed"]);
      expect(all.map((token) => token.name)).toEqual(["renamed", "newer"]);
    });

    test("should write a token's name and revoked flag and return the stored row", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const token = issue(identity.id);
      await accessTokenStore.insert(token);
      token.rename("rotated");
      token.revoke();

      // Action
      const stored = await accessTokenStore.update(token);
      const missing = await accessTokenStore.update(issue(identity.id));

      // Assert
      expect(stored?.toJSON()).toMatchObject({ id: token.id, name: "rotated", isAccessTokenRevoked: true });
      expect(missing).toBeNull();
    });

    test("should keep a column another update saved after this one read the token", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const token = issue(identity.id);
      await accessTokenStore.insert(token);
      const find = () => accessTokenStore.findForAuthMethod({ tokenId: token.id, authMethod: token.authMethod });
      const renaming = (await find()) as AccessToken;
      const revoking = (await find()) as AccessToken;
      revoking.revoke();
      await accessTokenStore.update(revoking);
      renaming.rename("rotated");

      // Action
      const stored = await accessTokenStore.update(renaming);

      // Assert
      expect(stored?.toJSON()).toMatchObject({ name: "rotated", isAccessTokenRevoked: true });
    });

    test("should delete only the identity's tokens of the method", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const other = await newIdentity();
      const tokens = [
        issue(identity.id),
        issue(identity.id),
        issue(identity.id, IdentityAuthMethod.UNIVERSAL_AUTH, null),
        issue(other.id)
      ];
      await Promise.all(tokens.map((token) => accessTokenStore.insert(token)));

      // Action
      const deleted = await accessTokenStore.deleteForAuthMethod({
        identityId: identity.id,
        authMethod: IdentityAuthMethod.TOKEN_AUTH
      });

      // Assert
      expect(deleted).toBe(2);
      const remaining = await Promise.all(tokens.map((token) => accessTokenStore.findById(token.id)));
      expect(remaining.map((found) => Boolean(found))).toEqual([false, false, true, true]);
    });

    test("should delete revoked, used up and expired tokens and keep live ones", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const live = issue(identity.id);
      const revoked = issue(identity.id);
      revoked.revoke();
      const usedUp = AccessToken.restore({ ...issue(identity.id).toJSON(), accessTokenNumUses: 5 });
      const expired = AccessToken.issue(
        {
          identityId: identity.id,
          authMethod: IdentityAuthMethod.TOKEN_AUTH,
          subOrganizationId: null,
          accessTokenTTL: 60,
          accessTokenMaxTTL: 0,
          accessTokenNumUsesLimit: 0,
          accessTokenPeriod: 0
        },
        new Date(Date.now() - 120_000)
      );
      await Promise.all([live, revoked, usedUp, expired].map((token) => accessTokenStore.insert(token)));

      // Action
      const deleted = await accessTokenStore.deleteExpiredBatch({ now: new Date(), limit: 5000 });

      // Assert
      expect(deleted).toBeGreaterThanOrEqual(3);
      const remaining = await Promise.all(
        [live, revoked, usedUp, expired].map((token) => accessTokenStore.findById(token.id))
      );
      expect(remaining.map((found) => Boolean(found))).toEqual([true, false, false, false]);
    });
  });
};
