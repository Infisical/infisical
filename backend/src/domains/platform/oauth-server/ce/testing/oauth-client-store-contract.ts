import { randomUUID } from "node:crypto";

import { OauthGrantType } from "@app/services/oauth-client/oauth-client-types";

import { OauthClient } from "../models/oauth-client";
import { TOauthClientStore } from "../services/dependencies";
import { InMemoryOauthClientStore } from "./in-memory-oauth-client-store";

// A client belongs to an org, which Postgres enforces, so each backend creates its own.
export type TOauthClientStoreFixture = {
  oauthClientStore: TOauthClientStore;
  newOrg: () => Promise<string>;
};

export const inMemoryOauthClientStoreFixture = async (): Promise<TOauthClientStoreFixture> => ({
  oauthClientStore: new InMemoryOauthClientStore(),
  newOrg: async () => randomUUID()
});

const redirectClient = (orgId: string) =>
  OauthClient.register({
    orgId,
    name: "Acme Agent",
    description: "Runs the nightly sync",
    grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
    redirectUris: ["https://acme.example.com/callback"],
    requirePkce: true,
    accessTokenTTL: 3600,
    clientSecretHash: "hash-1",
    clientSecretPrefix: "ab12"
  });

const exchangeClient = (orgId: string) =>
  OauthClient.register({
    orgId,
    name: "Acme Backend",
    grantTypes: [OauthGrantType.TokenExchange],
    redirectUris: [],
    tokenExchangeAudience: "api://acme",
    tokenExchangeIdpSatisfiesMfa: true,
    clientSecretHash: "hash-2",
    clientSecretPrefix: "cd34"
  });

export const describeOauthClientStoreContract = (name: string, setup: () => Promise<TOauthClientStoreFixture>) => {
  describe(`OauthClientStore contract: ${name}`, () => {
    test("should insert a client and find it by client ID and by ID within its org", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const orgId = await newOrg();
      const client = await oauthClientStore.insert(redirectClient(orgId));

      // Action
      const byClientId = await oauthClientStore.findByClientId(client.clientId);
      const byId = await oauthClientStore.findByIdInOrg(client.id, orgId);

      // Assert
      expect(byClientId?.toJSON()).toMatchObject({
        id: client.id,
        orgId,
        name: "Acme Agent",
        description: "Runs the nightly sync",
        clientId: client.clientId,
        clientSecretHash: "hash-1",
        clientSecretPrefix: "ab12",
        redirectUris: ["https://acme.example.com/callback"],
        requirePkce: true,
        grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
        tokenExchangeAudience: null,
        tokenExchangeIdpSatisfiesMfa: false,
        accessTokenTTL: 3600
      });
      expect(byId?.id).toBe(client.id);
    });

    test("should keep a token exchange client's audience and MFA declaration", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const client = await oauthClientStore.insert(exchangeClient(await newOrg()));

      // Action
      const found = await oauthClientStore.findByClientId(client.clientId);

      // Assert
      expect(found?.toJSON()).toMatchObject({
        description: null,
        redirectUris: [],
        grantTypes: [OauthGrantType.TokenExchange],
        tokenExchangeAudience: "api://acme",
        tokenExchangeIdpSatisfiesMfa: true
      });
    });

    test("should find nothing for an unknown client, another org's client or an ID that isn't a UUID", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const client = await oauthClientStore.insert(redirectClient(await newOrg()));

      // Action
      const unknown = await oauthClientStore.findByClientId("oauth_client_unknown");
      const otherOrg = await oauthClientStore.findByIdInOrg(client.id, await newOrg());
      const notUuid = await oauthClientStore.findByIdInOrg("not-a-uuid", client.orgId);

      // Assert
      expect(unknown).toBeNull();
      expect(otherOrg).toBeNull();
      expect(notUuid).toBeNull();
    });

    test("should list only the org's own clients", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const [orgId, otherOrgId] = [await newOrg(), await newOrg()];
      const own = await oauthClientStore.insert(redirectClient(orgId));
      await oauthClientStore.insert(redirectClient(otherOrgId));

      // Action
      const listed = await oauthClientStore.listByOrgId(orgId);

      // Assert
      expect(listed.map((client) => client.id)).toEqual([own.id]);
    });

    test("should save a configuration change without undoing a secret rotation made since the client was read", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const stored = await oauthClientStore.insert(redirectClient(await newOrg()));
      const editing = (await oauthClientStore.findByClientId(stored.clientId))!;
      const rotating = (await oauthClientStore.findByClientId(stored.clientId))!;
      rotating.rotateSecret({ clientSecretHash: "hash-rotated", clientSecretPrefix: "ef56" });
      await oauthClientStore.saveSecret(rotating);
      editing.reconfigure({ name: "Renamed", accessTokenTTL: 7200, requirePkce: false });

      // Action
      const saved = await oauthClientStore.saveConfiguration(editing);

      // Assert
      expect(saved?.toJSON()).toMatchObject({
        name: "Renamed",
        accessTokenTTL: 7200,
        requirePkce: false,
        clientSecretHash: "hash-rotated",
        clientSecretPrefix: "ef56"
      });
    });

    test("should save a secret rotation without undoing a configuration change made since the client was read", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const stored = await oauthClientStore.insert(redirectClient(await newOrg()));
      const rotating = (await oauthClientStore.findByClientId(stored.clientId))!;
      const editing = (await oauthClientStore.findByClientId(stored.clientId))!;
      editing.reconfigure({ redirectUris: ["https://acme.example.com/other"], description: null });
      await oauthClientStore.saveConfiguration(editing);
      rotating.rotateSecret({ clientSecretHash: "hash-rotated", clientSecretPrefix: "ef56" });

      // Action
      const saved = await oauthClientStore.saveSecret(rotating);

      // Assert
      expect(saved?.toJSON()).toMatchObject({
        redirectUris: ["https://acme.example.com/other"],
        description: null,
        clientSecretHash: "hash-rotated"
      });
    });

    test("should clear the redirect flow's fields when a client becomes a token exchange client", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const client = await oauthClientStore.insert(redirectClient(await newOrg()));
      client.reconfigure({
        grantTypes: [OauthGrantType.TokenExchange],
        redirectUris: [],
        requirePkce: false,
        tokenExchangeAudience: "api://acme"
      });

      // Action
      await oauthClientStore.saveConfiguration(client);

      // Assert
      expect((await oauthClientStore.findByClientId(client.clientId))?.toJSON()).toMatchObject({
        grantTypes: [OauthGrantType.TokenExchange],
        redirectUris: [],
        requirePkce: false,
        tokenExchangeAudience: "api://acme"
      });
    });

    test("should delete a client and return it, and delete nothing the second time", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const client = await oauthClientStore.insert(redirectClient(await newOrg()));

      // Action
      const deleted = await oauthClientStore.delete(client.id);
      const again = await oauthClientStore.delete(client.id);

      // Assert
      expect(deleted?.clientId).toBe(client.clientId);
      expect(again).toBeNull();
      expect(await oauthClientStore.findByClientId(client.clientId)).toBeNull();
    });

    test("should save and delete nothing for a client that is gone", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const orphan = redirectClient(await newOrg());

      // Action
      const savedConfiguration = await oauthClientStore.saveConfiguration(orphan);
      const savedSecret = await oauthClientStore.saveSecret(orphan);
      const deleted = await oauthClientStore.delete(orphan.id);

      // Assert
      expect(savedConfiguration).toBeNull();
      expect(savedSecret).toBeNull();
      expect(deleted).toBeNull();
    });

    test("should read a client for update, and nothing for one that is gone or an ID that isn't a UUID", async () => {
      // Setup
      const { oauthClientStore, newOrg } = await setup();
      const client = await oauthClientStore.insert(redirectClient(await newOrg()));

      // Action
      const found = await oauthClientStore.findForUpdate(client.id);
      const missing = await oauthClientStore.findForUpdate(randomUUID());
      const notUuid = await oauthClientStore.findForUpdate("not-a-uuid");

      // Assert
      expect(found?.clientId).toBe(client.clientId);
      expect(missing).toBeNull();
      expect(notUuid).toBeNull();
    });
  });
};
