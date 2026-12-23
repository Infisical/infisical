import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";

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

const { TOKEN_AUTH } = IdentityAuthMethod;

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
        version: expect.any(String) as string,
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
      const storedOlder = (await accessTokenStore.findForAuthMethod({
        tokenId: older.id,
        authMethod: TOKEN_AUTH
      })) as AccessToken;
      storedOlder.rename("renamed");
      await accessTokenStore.update(storedOlder);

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
      expect(firstPage.tokens.map((token) => token.name)).toEqual(["renamed"]);
      expect(firstPage.totalCount).toBe(2);
      expect(all.tokens.map((token) => token.name)).toEqual(["renamed", "newer"]);
      expect(all.totalCount).toBe(2);
    });

    test("should page through tokens that share an updatedAt without repeating or dropping one", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const sameTime = new Date(Date.now() - 60_000);
      const inserted = Array.from({ length: 5 }, () =>
        AccessToken.restore({
          ...issue(identity.id, TOKEN_AUTH, null).toJSON(),
          createdAt: sameTime,
          updatedAt: sameTime
        })
      );
      await Promise.all(inserted.map((token) => accessTokenStore.insert(token)));

      // Action
      const pages = await Promise.all(
        [0, 2, 4].map((offset) =>
          accessTokenStore.listForAuthMethod({ identityId: identity.id, authMethod: TOKEN_AUTH, offset, limit: 2 })
        )
      );

      // Assert
      const paged = pages.flatMap((page) => page.tokens.map((token) => token.id));
      expect(paged).toHaveLength(5);
      expect(new Set(paged)).toEqual(new Set(inserted.map((token) => token.id)));
      expect(pages.map((page) => page.totalCount)).toEqual([5, 5, 5]);
    });

    test("should write a token's name and revoked flag and return the stored row", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const issued = issue(identity.id);
      await accessTokenStore.insert(issued);
      const token = (await accessTokenStore.findForAuthMethod({
        tokenId: issued.id,
        authMethod: TOKEN_AUTH
      })) as AccessToken;
      token.rename("rotated");
      token.revoke();
      const removed = issue(identity.id, IdentityAuthMethod.UNIVERSAL_AUTH);
      await accessTokenStore.insert(removed);
      const readBeforeDelete = (await accessTokenStore.findForAuthMethod({
        tokenId: removed.id,
        authMethod: IdentityAuthMethod.UNIVERSAL_AUTH
      })) as AccessToken;
      await accessTokenStore.deleteForAuthMethod({
        identityId: identity.id,
        authMethod: IdentityAuthMethod.UNIVERSAL_AUTH
      });

      // Action
      const stored = await accessTokenStore.update(token);
      const missing = accessTokenStore.update(readBeforeDelete);

      // Assert
      expect(stored.toJSON()).toMatchObject({ id: token.id, name: "rotated", isAccessTokenRevoked: true });
      await expect(missing).rejects.toBeInstanceOf(EntityNotFoundError);
    });

    test("should refuse a rename over a version another save moved past", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const token = issue(identity.id);
      await accessTokenStore.insert(token);
      const first = (await accessTokenStore.findForAuthMethod({
        tokenId: token.id,
        authMethod: TOKEN_AUTH
      })) as AccessToken;
      const second = (await accessTokenStore.findForAuthMethod({
        tokenId: token.id,
        authMethod: TOKEN_AUTH
      })) as AccessToken;
      first.rename("first");
      await accessTokenStore.update(first);
      second.rename("second");

      // Action
      const result = accessTokenStore.update(second);

      // Assert
      await expect(result).rejects.toBeInstanceOf(StateConflictError);
      const found = await accessTokenStore.findForAuthMethod({ tokenId: token.id, authMethod: TOKEN_AUTH });
      expect(found?.name).toBe("first");
    });

    test("should revoke over a rename saved after the read, and refuse a rename read before the revocation", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const token = issue(identity.id);
      await accessTokenStore.insert(token);
      const renamedFirst = (await accessTokenStore.findForAuthMethod({
        tokenId: token.id,
        authMethod: TOKEN_AUTH
      })) as AccessToken;
      const renamedLater = (await accessTokenStore.findForAuthMethod({
        tokenId: token.id,
        authMethod: TOKEN_AUTH
      })) as AccessToken;
      renamedFirst.rename("before revocation");
      await accessTokenStore.update(renamedFirst);

      // Action
      const revoked = await accessTokenStore.revoke(token.id);
      renamedLater.rename("after revocation");
      const lateRename = accessTokenStore.update(renamedLater);

      // Assert
      expect(revoked?.toJSON()).toMatchObject({ name: "before revocation", isAccessTokenRevoked: true });
      await expect(lateRename).rejects.toBeInstanceOf(StateConflictError);
      const found = await accessTokenStore.findForAuthMethod({ tokenId: token.id, authMethod: TOKEN_AUTH });
      expect(found?.toJSON()).toMatchObject({ name: "before revocation", isAccessTokenRevoked: true });
    });

    test("should revoke nothing for a token that does not exist", async () => {
      // Setup
      const { accessTokenStore } = await setup();

      // Action
      const revoked = await accessTokenStore.revoke(randomUUID());

      // Assert
      expect(revoked).toBeNull();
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

    test("should count tokens that can still renew, whatever their TTL or uses", async () => {
      // Setup
      const { accessTokenStore, newIdentity } = await setup();
      const identity = await newIdentity();
      const issuedSecondsAgo = (
        secondsAgo: number,
        overrides: { accessTokenMaxTTL?: number; accessTokenPeriod?: number } = {}
      ) => {
        const at = new Date(Date.now() - secondsAgo * 1000);
        return AccessToken.restore({ ...issue(identity.id).toJSON(), ...overrides, createdAt: at, updatedAt: at });
      };
      const pastTtlWithinMaxTtl = issuedSecondsAgo(5400);
      const periodic = issuedSecondsAgo(30 * 24 * 3600, { accessTokenMaxTTL: 0, accessTokenPeriod: 3600 });
      const pastMaxTtl = issuedSecondsAgo(3 * 3600);
      const revoked = issue(identity.id);
      revoked.revoke();
      await Promise.all(
        [pastTtlWithinMaxTtl, periodic, pastMaxTtl, revoked, issue(identity.id, IdentityAuthMethod.UNIVERSAL_AUTH)].map(
          (token) => accessTokenStore.insert(token)
        )
      );

      // Action
      const count = await accessTokenStore.countLiveForAuthMethod({ identityId: identity.id, authMethod: TOKEN_AUTH });

      // Assert
      expect(count).toBe(2);
    });
  });
};
