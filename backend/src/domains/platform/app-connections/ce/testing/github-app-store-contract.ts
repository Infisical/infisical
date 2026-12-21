import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { GatewayRoute } from "../models/gateway-route";
import { GitHubApp } from "../models/github-app";
import { GitHubConnectionMethod } from "../models/providers/github/github-connection-enums";
import { TAppConnectionStore, TGitHubAppStore } from "../services/dependencies";

type TStores = { gitHubAppStore: TGitHubAppStore; appConnectionStore: TAppConnectionStore };

export type TGitHubAppStoreHarness = TStores & {
  // Locks and delete need stores bound to one tx.
  transaction: <T>(work: (stores: TStores) => Promise<T>) => Promise<T>;
  // Postgres needs real org and project rows behind these ids.
  newOrg: () => Promise<string>;
  newProject: (orgId: string) => Promise<string>;
};

type TScope = { orgId: string; projectId?: string | null };

const gitHubAppIn = (scope: TScope, name = `app-${randomUUID()}`) =>
  GitHubApp.create({
    scope: ConnectionScope.of(scope),
    name,
    instanceType: "cloud",
    manifest: {
      id: 1234,
      slug: `slug-${randomUUID()}`,
      clientId: "client-id",
      clientSecret: "client-secret",
      privateKey: "pem",
      htmlUrl: "https://github.com/apps/slug",
      ownerLogin: "acme"
    },
    encryptedClientSecret: Buffer.from("enc-secret"),
    encryptedPrivateKey: Buffer.from("enc-pem")
  });

const connectionIn = (
  scope: TScope,
  provider = AppConnectionProvider.GitHub,
  method: string = GitHubConnectionMethod.App
) =>
  AppConnection.create({
    name: `connection-${randomUUID()}`,
    provider,
    method,
    scope: ConnectionScope.of(scope),
    route: GatewayRoute.of({}),
    encryptedCredentials: Buffer.from("{}"),
    encryptedConfiguration: null
  });

export const describeGitHubAppStoreContract = (name: string, setup: () => Promise<TGitHubAppStoreHarness>) => {
  describe(`${name} (contract)`, () => {
    test("reads back what it inserted, only inside its org", async () => {
      const { gitHubAppStore, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);

      const created = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId, projectId }, "sync"));

      expect(created?.toJSON()).toMatchObject({
        orgId,
        projectId,
        name: "sync",
        appId: "1234",
        clientId: "client-id",
        owner: "acme",
        host: null,
        instanceType: "cloud"
      });
      const found = await gitHubAppStore.findById(created!.id, orgId);
      expect(found?.encryptedPrivateKey.toString()).toBe("enc-pem");
      expect(found?.encryptedClientSecret.toString()).toBe("enc-secret");
      expect(await gitHubAppStore.findById(created!.id, await newOrg())).toBeNull();
      expect(await gitHubAppStore.findById(randomUUID(), orgId)).toBeNull();
    });

    test("finds and lists by scope: the org's own apps, or one project's", async () => {
      const { gitHubAppStore, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      const orgApp = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }, "shared-name"));
      const projectApp = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId, projectId }, "shared-name"));

      expect((await gitHubAppStore.findByName({ orgId, projectId: null, name: "shared-name" }))?.id).toBe(orgApp!.id);
      expect((await gitHubAppStore.findByName({ orgId, projectId, name: "shared-name" }))?.id).toBe(projectApp!.id);
      expect(await gitHubAppStore.findByName({ orgId, projectId: null, name: "other" })).toBeNull();

      expect((await gitHubAppStore.listByScope({ orgId, projectId: null })).map((app) => app.id)).toEqual([orgApp!.id]);
      expect((await gitHubAppStore.listByScope({ orgId, projectId })).map((app) => app.id)).toEqual([projectApp!.id]);
    });

    test("refuses a name already taken in the same scope, and allows it in another", async () => {
      const { gitHubAppStore, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      const otherProjectId = await newProject(orgId);

      expect(await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }, "taken"))).not.toBeNull();
      expect(await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }, "taken"))).toBeNull();

      expect(await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId, projectId }, "taken"))).not.toBeNull();
      expect(await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId, projectId }, "taken"))).toBeNull();
      expect(
        await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId, projectId: otherProjectId }, "taken"))
      ).not.toBeNull();
      expect(await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId: await newOrg() }, "taken"))).not.toBeNull();

      expect(await gitHubAppStore.listByScope({ orgId, projectId: null })).toHaveLength(1);
    });

    test("lets only one of two concurrent inserts claim a name", async () => {
      const { gitHubAppStore, newOrg } = await setup();
      const orgId = await newOrg();

      const results = await Promise.all([
        gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }, "raced")),
        gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }, "raced"))
      ]);

      expect(results.filter((app) => app !== null)).toHaveLength(1);
      expect(await gitHubAppStore.listByScope({ orgId, projectId: null })).toHaveLength(1);
    });

    test("locks an app inside its org only", async () => {
      const { gitHubAppStore, transaction, newOrg } = await setup();
      const orgId = await newOrg();
      const app = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }));

      const locked = await transaction((stores) => stores.gitHubAppStore.lockForUpdate(app!.id, orgId));
      const elsewhere = await transaction(async (stores) =>
        stores.gitHubAppStore.lockForUpdate(app!.id, await newOrg())
      );

      expect(locked?.id).toBe(app!.id);
      expect(elsewhere).toBeNull();
    });

    test("deletes an unused app, and refuses one a connection links to", async () => {
      const { gitHubAppStore, appConnectionStore, transaction, newOrg } = await setup();
      const orgId = await newOrg();
      const unused = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }));
      const used = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }, "in-use"));
      const connection = await appConnectionStore.insert(connectionIn({ orgId }));
      await appConnectionStore.linkGitHubApp(connection.id, used!.id);

      await transaction((stores) => stores.gitHubAppStore.delete(unused!));
      const refusal = await transaction((stores) => stores.gitHubAppStore.delete(used!)).catch(
        (error: unknown) => error
      );

      expect(await gitHubAppStore.findById(unused!.id, orgId)).toBeNull();
      expect(refusal).toBeInstanceOf(RuleViolationError);
      expect((refusal as Error).message).toBe(
        'Cannot delete GitHub App "in-use" while it is in use by a connection. Remove those connections first.'
      );
      expect(await gitHubAppStore.findById(used!.id, orgId)).not.toBeNull();
    });

    test("refuses to link a connection to an app that no longer exists", async () => {
      const { appConnectionStore, newOrg } = await setup();
      const orgId = await newOrg();
      const connection = await appConnectionStore.insert(connectionIn({ orgId }));

      await expect(appConnectionStore.linkGitHubApp(connection.id, randomUUID())).rejects.toThrow(
        "The selected GitHub App no longer exists. Please try again."
      );
    });

    test("counts linked connections per app across the org, and unlinked GitHub App connections under null", async () => {
      const { gitHubAppStore, appConnectionStore, transaction, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      const otherOrgId = await newOrg();
      const orgApp = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }));
      const otherApp = await gitHubAppStore.insertIfNameFree(gitHubAppIn({ orgId }));

      const fromOrg = await appConnectionStore.insert(connectionIn({ orgId }));
      const fromProject = await appConnectionStore.insert(connectionIn({ orgId, projectId }));
      const relinked = await appConnectionStore.insert(connectionIn({ orgId }));
      const unlinked = await appConnectionStore.insert(connectionIn({ orgId }));
      const deleted = await appConnectionStore.insert(connectionIn({ orgId }));
      await appConnectionStore.insert(
        connectionIn({ orgId }, AppConnectionProvider.GitHub, GitHubConnectionMethod.OAuth)
      );
      await appConnectionStore.insert(connectionIn({ orgId }, AppConnectionProvider.AWS, "access-key"));
      await appConnectionStore.insert(connectionIn({ orgId: otherOrgId }));

      await appConnectionStore.linkGitHubApp(fromOrg.id, orgApp!.id);
      await appConnectionStore.linkGitHubApp(fromProject.id, orgApp!.id);
      await appConnectionStore.linkGitHubApp(relinked.id, otherApp!.id);
      await appConnectionStore.linkGitHubApp(relinked.id, orgApp!.id);
      await appConnectionStore.linkGitHubApp(unlinked.id, otherApp!.id);
      await appConnectionStore.linkGitHubApp(unlinked.id, null);
      await appConnectionStore.linkGitHubApp(deleted.id, otherApp!.id);
      await transaction((stores) => stores.appConnectionStore.delete(deleted));

      const counts = await appConnectionStore.countConnectionsPerGitHubApp(orgId);

      expect(counts.get(orgApp!.id)).toBe(3);
      expect(counts.has(otherApp!.id)).toBe(false);
      // Only the unlinked one: OAuth, AWS and other-org connections don't count.
      expect(counts.get(null)).toBe(1);
      expect((await appConnectionStore.countConnectionsPerGitHubApp(await newOrg())).get(null)).toBe(0);
    });
  });
};
