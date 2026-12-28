import { beforeAll, describe, expect, test, vi } from "vitest";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { getMissingGatewayMessage } from "@app/domains/platform/gateway/ce/module";
import { FakeGatewayAttachService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-attach-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionAppConnectionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { User } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ConnectionScope } from "../../models/connection-scope";
import { GitHubApp } from "../../models/github-app";
import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
import { buildAppConnections } from "../../testing/build-app-connections";
import { TConvertedGitHubAppManifest } from "../dependencies";
import { TConnectionAction } from "../helpers/connection-permissions";

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

const ORG_ID = "0b9c1d6e-2f0a-4c57-8e0b-6a2f7f3f5a11";
const PROJECT_ID = "7c1d5e0a-3b6f-4a28-9d41-5e8a2c0b9f33";
const AUTH_SECRET = "test-auth-secret";

const principal = userPrincipal({ username: "ada", email: "ada@example.com", authMethod: AuthMethod.EMAIL });
const actor = actorContext({ principal, org: actorOrg({ id: ORG_ID }) });

const accountOf = (overrides: { email?: string | null; superAdmin?: boolean } = {}) =>
  User.restore({
    id: principal.id,
    username: "ada",
    email: "ada@example.com",
    isGhost: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  });

type TOrgRule = OrgPermissionAppConnectionActions | OrgPermissionGatewayActions;
const orgCan = (...actions: TOrgRule[]) =>
  Permission.fromRules({
    rules: actions.map((action) => ({
      action,
      subject: Object.values(OrgPermissionGatewayActions).includes(action as OrgPermissionGatewayActions)
        ? OrgPermissionSubjects.Gateway
        : OrgPermissionSubjects.AppConnections
    }))
  });
const projectCan = (...actions: TConnectionAction[]) =>
  Permission.fromRules({
    rules: actions.map((action) => ({
      action: ProjectPermissionAppConnectionActions[action],
      subject: ProjectPermissionSub.AppConnections
    }))
  });

const { Read, Create, Delete, Connect } = OrgPermissionAppConnectionActions;

const converted: TConvertedGitHubAppManifest = {
  id: 42,
  slug: "my-app",
  clientId: "client-id",
  clientSecret: "client-secret",
  privateKey: "private-key",
  htmlUrl: "https://github.com/apps/my-app",
  ownerLogin: "acme"
};

const credentials = {
  appId: "42",
  slug: "my-app",
  clientId: "client-id",
  clientSecret: "client-secret",
  privateKey: "private-key",
  host: null,
  instanceType: "cloud" as const
};

type TBuildOptions = Parameters<typeof buildAppConnections>[0];

const build = (options: TBuildOptions = {}) => {
  const providers = {
    assertGitHubHostAllowed: vi.fn(),
    convertGitHubAppManifest: vi.fn(async () => converted),
    uninstallGitHubAppInstallations: vi.fn(async () => undefined),
    ...options?.providers
  };
  const built = buildAppConnections({
    orgPermission: orgCan(Read, Create, Delete, Connect),
    users: [accountOf()],
    ...options,
    providers
  });
  return { ...built, providers };
};

const seedApp = async (built: ReturnType<typeof build>, scope: { projectId?: string | null } = {}, name = "my-app") => {
  const app = GitHubApp.create({
    scope: ConnectionScope.of({ orgId: ORG_ID, ...scope }),
    name,
    instanceType: "cloud",
    registered: converted,
    encryptedClientSecret: Buffer.from("s"),
    encryptedPrivateKey: Buffer.from("k")
  });
  await built.stores.gitHubAppStore.insertIfNameFree(app);
  return app;
};

const initiate = (built: ReturnType<typeof build>, dto: Record<string, unknown> = {}, who = actor) =>
  built.gitHubAppsService.initiateManifestCreation(
    { name: "my-app", instanceType: "cloud", installState: "install-state", ...dto },
    who
  );

type TStateClaims = { jti: string; exp: number; [key: string]: unknown };
const decodeState = (state: string) => crypto.jwt().decode(state) as TStateClaims;

const signState = (claims: Record<string, unknown>, secret = AUTH_SECRET, expiresIn: string | number = "10m") =>
  crypto.jwt().sign(
    {
      jti: crypto.nativeCrypto.randomUUID(),
      orgId: ORG_ID,
      projectId: null,
      actorId: principal.id,
      actorType: ActorType.USER,
      authMethod: AuthMethod.EMAIL,
      name: "my-app",
      instanceType: "cloud",
      githubOrg: "",
      githubHost: "",
      gatewayId: null,
      gatewayPoolId: null,
      installState: "install-state",
      ...claims
    },
    secret,
    { expiresIn }
  );

const callback = (built: ReturnType<typeof build>, state: string, sessionActorFor = vi.fn(async () => actor)) => ({
  sessionActorFor,
  result: built.gitHubAppsService.handleManifestCallback({ code: "the-code", state, sessionActorFor })
});

describe("listGitHubApps", () => {
  test("lists the org's apps with connection counts", async () => {
    const built = build({
      orgPermission: orgCan(Read),
      instanceConfig: { getOverridableEnv: async () => ({}) as never }
    });
    const app = await seedApp(built);
    const connection = built.state.seed({ app: AppConnectionProvider.GitHub, orgId: ORG_ID });
    built.state.gitHubAppLinks.set(connection.id, app.id);

    const apps = await built.gitHubAppsService.listGitHubApps(actor);

    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ id: app.id, name: "my-app", projectId: null, connectionCount: 1 });
  });

  test("refuses without Read", async () => {
    const built = build({ orgPermission: Permission.none() });

    await expect(built.gitHubAppsService.listGitHubApps(actor)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("in a project, includes org apps only with org Connect", async () => {
    const instanceConfig = { getOverridableEnv: async () => ({}) as never };
    const withConnect = build({
      projectPermission: projectCan("Read"),
      orgPermission: orgCan(Connect),
      instanceConfig
    });
    await seedApp(withConnect, {}, "org-app");
    await seedApp(withConnect, { projectId: PROJECT_ID }, "project-app");
    const withoutConnect = build({
      projectPermission: projectCan("Read"),
      orgPermission: orgCan(Read),
      instanceConfig
    });
    await seedApp(withoutConnect, {}, "org-app");
    await seedApp(withoutConnect, { projectId: PROJECT_ID }, "project-app");

    const connected = await withConnect.gitHubAppsService.listGitHubApps(actor, PROJECT_ID);
    const unconnected = await withoutConnect.gitHubAppsService.listGitHubApps(actor, PROJECT_ID);

    expect(connected.map((app) => app.name)).toEqual(["org-app", "project-app"]);
    expect(unconnected.map((app) => app.name)).toEqual(["project-app"]);
  });

  test("project scope needs the project's Read permission", async () => {
    const built = build({ projectPermission: Permission.none() });

    await expect(built.gitHubAppsService.listGitHubApps(actor, PROJECT_ID)).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });

  test("the instance's app comes first, and only when both its id and slug are set", async () => {
    const env = {
      INF_APP_CONNECTION_GITHUB_APP_ID: "999",
      INF_APP_CONNECTION_GITHUB_APP_SLUG: "instance-app",
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID: "instance-client",
      INF_APP_CONNECTION_GITHUB_APP_HOST: "ghe.example.com"
    };
    const built = build({
      orgPermission: orgCan(Read),
      instanceConfig: { getOverridableEnv: async () => env as never }
    });
    await seedApp(built);
    built.state.seed({ app: AppConnectionProvider.GitHub, method: GitHubConnectionMethod.App, orgId: ORG_ID });

    const apps = await built.gitHubAppsService.listGitHubApps(actor);

    expect(apps.map((app) => app.name)).toEqual(["instance-app", "my-app"]);
    expect(apps[0]).toEqual({
      id: null,
      orgId: ORG_ID,
      projectId: null,
      name: "instance-app",
      appId: "999",
      slug: "instance-app",
      clientId: "instance-client",
      owner: null,
      host: "ghe.example.com",
      instanceType: null,
      connectionCount: 1,
      createdAt: null,
      updatedAt: null
    });

    const { INF_APP_CONNECTION_GITHUB_APP_SLUG: _slug, ...withoutSlug } = env;
    const partial = build({
      orgPermission: orgCan(Read),
      instanceConfig: { getOverridableEnv: async () => withoutSlug as never }
    });
    await expect(partial.gitHubAppsService.listGitHubApps(actor)).resolves.toEqual([]);
  });
});

describe("deleteGitHubApp", () => {
  const instanceConfig = { getOverridableEnv: async () => ({}) as never };

  test("an app in another org reads as missing", async () => {
    const built = build();
    const app = await seedApp(built);
    const otherOrg = actorContext({ principal, org: actorOrg({ id: "other-org" }) });

    const result = built.gitHubAppsService.deleteGitHubApp(app.id, otherOrg);

    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(`GitHub App with id ${app.id} not found in this organization.`);
  });

  test("refuses without Delete, and does not uninstall", async () => {
    const credentialsOf = vi.fn(async () => credentials);
    const built = build({ orgPermission: orgCan(Read), gitHubAppCredentials: { credentialsOf } });
    const app = await seedApp(built);

    await expect(built.gitHubAppsService.deleteGitHubApp(app.id, actor)).rejects.toBeInstanceOf(PermissionDeniedError);

    expect(built.state.gitHubApps.has(app.id)).toBe(true);
    expect(credentialsOf).not.toHaveBeenCalled();
    expect(built.providers.uninstallGitHubAppInstallations).not.toHaveBeenCalled();
  });

  test("a project app is checked against the project's permissions", async () => {
    const built = build({ orgPermission: orgCan(Delete), projectPermission: projectCan("Read") });
    const app = await seedApp(built, { projectId: PROJECT_ID });

    await expect(built.gitHubAppsService.deleteGitHubApp(app.id, actor)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("an app in use is refused with the pluralized count, and nothing is decrypted or uninstalled", async () => {
    const credentialsOf = vi.fn(async () => credentials);
    const built = build({ gitHubAppCredentials: { credentialsOf } });
    const app = await seedApp(built);
    [1, 2].forEach(() => {
      const connection = built.state.seed({ app: AppConnectionProvider.GitHub, orgId: ORG_ID });
      built.state.gitHubAppLinks.set(connection.id, app.id);
    });

    const result = built.gitHubAppsService.deleteGitHubApp(app.id, actor);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      'Cannot delete GitHub App "my-app" while it is in use by 2 connections. Remove those connections first.'
    );
    expect(built.state.gitHubApps.has(app.id)).toBe(true);
    expect(credentialsOf).not.toHaveBeenCalled();
    expect(built.providers.uninstallGitHubAppInstallations).not.toHaveBeenCalled();
  });

  test("one connection reads in the singular", async () => {
    const built = build({ gitHubAppCredentials: { credentialsOf: async () => credentials } });
    const app = await seedApp(built);
    const connection = built.state.seed({ app: AppConnectionProvider.GitHub, orgId: ORG_ID });
    built.state.gitHubAppLinks.set(connection.id, app.id);

    await expect(built.gitHubAppsService.deleteGitHubApp(app.id, actor)).rejects.toThrow("in use by 1 connection.");
  });

  test("deletes the app, then decrypts the deleted app's credentials and uninstalls once", async () => {
    const order: string[] = [];
    const stored = { count: () => 0 };
    const credentialsOf = vi.fn<(app: GitHubApp) => Promise<typeof credentials>>(async () => {
      order.push(`decrypt:${stored.count()}`);
      return credentials;
    });
    const uninstallGitHubAppInstallations = vi.fn(async () => {
      order.push(`uninstall:${stored.count()}`);
    });
    const built = build({
      gitHubAppCredentials: { credentialsOf },
      providers: { uninstallGitHubAppInstallations },
      instanceConfig
    });
    stored.count = () => built.state.gitHubApps.size;
    const app = await seedApp(built);

    const deleted = await built.gitHubAppsService.deleteGitHubApp(app.id, actor);

    expect(deleted).toMatchObject({ id: app.id, name: "my-app", connectionCount: 0 });
    expect(built.state.gitHubApps.size).toBe(0);
    expect(credentialsOf).toHaveBeenCalledTimes(1);
    expect(credentialsOf.mock.calls[0][0].id).toBe(app.id);
    expect(uninstallGitHubAppInstallations).toHaveBeenCalledTimes(1);
    expect(uninstallGitHubAppInstallations).toHaveBeenCalledWith(credentials, app.id);
    expect(order).toEqual(["decrypt:0", "uninstall:0"]);
  });

  test("losing a race with another delete reads as missing, and only the winner uninstalls", async () => {
    const uninstallGitHubAppInstallations = vi.fn(async () => undefined);
    const built = build({
      gitHubAppCredentials: { credentialsOf: async () => credentials },
      providers: { uninstallGitHubAppInstallations },
      instanceConfig
    });
    const app = await seedApp(built);
    built.state.beforeLock = () => {
      built.state.gitHubApps.delete(app.id);
    };

    await expect(built.gitHubAppsService.deleteGitHubApp(app.id, actor)).rejects.toBeInstanceOf(EntityNotFoundError);

    expect(uninstallGitHubAppInstallations).not.toHaveBeenCalled();
  });

  test("unreadable credentials still delete the app and skip the uninstall", async () => {
    const built = build({
      gitHubAppCredentials: {
        credentialsOf: async () => {
          throw new Error("kms down");
        }
      }
    });
    const app = await seedApp(built);

    await expect(built.gitHubAppsService.deleteGitHubApp(app.id, actor)).resolves.toMatchObject({ id: app.id });

    expect(built.state.gitHubApps.size).toBe(0);
    expect(built.providers.uninstallGitHubAppInstallations).not.toHaveBeenCalled();
  });
});

describe("initiateManifestCreation", () => {
  const orgCreate = orgCan(Create);

  test("refuses without Create", async () => {
    const built = build({ orgPermission: orgCan(Read) });

    await expect(initiate(built)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("refuses a name the org already uses", async () => {
    const built = build({ orgPermission: orgCreate });
    await seedApp(built);

    const result = initiate(built);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow('A GitHub App with name "my-app" already exists in this organization.');
  });

  test("a project name clash says project", async () => {
    const built = build({ projectPermission: projectCan("Create") });
    await seedApp(built, { projectId: PROJECT_ID });

    await expect(initiate(built, { projectId: PROJECT_ID })).rejects.toThrow(
      'A GitHub App with name "my-app" already exists in this project.'
    );
  });

  test("the same name in another scope is free", async () => {
    const built = build({ projectPermission: projectCan("Create") });
    await seedApp(built);

    await expect(initiate(built, { projectId: PROJECT_ID })).resolves.toBeDefined();
  });

  test("a refused host propagates", async () => {
    const built = build({
      orgPermission: orgCreate,
      providers: {
        assertGitHubHostAllowed: () => {
          throw new RuleViolationError({ message: "host refused" });
        }
      }
    });

    await expect(initiate(built, { githubHost: "ghe.example.com" })).rejects.toThrow("host refused");
  });

  test("refuses without SITE_URL", async () => {
    const built = build({ orgPermission: orgCreate, gitHubAppsConfig: { siteUrl: undefined } });

    await expect(initiate(built)).rejects.toThrow(
      "SITE_URL is not configured. Please set it in your environment to use GitHub App manifest creation."
    );
  });

  describe("gateway", () => {
    const gatewayRead = (found: boolean, gatewayAttachService = new FakeGatewayAttachService()) => ({
      gatewayReadService: { findGatewayById: vi.fn(async () => (found ? ({} as never) : null)) } as never,
      gatewayAttachService
    });

    test("needs a plan with gateways", async () => {
      const built = build({ orgPermission: orgCreate, gateway: gatewayRead(true) });

      await expect(initiate(built, { gatewayId: "gw-1" })).rejects.toThrow(
        "Your current plan does not support gateway usage with app connections."
      );
    });

    test("needs the AttachGateways permission", async () => {
      const license = new FakeLicenseService().setPlan(ORG_ID, { gateway: true });
      const built = build({ orgPermission: orgCreate, licenseService: license, gateway: gatewayRead(true) });

      await expect(initiate(built, { gatewayId: "gw-1" })).rejects.toBeInstanceOf(PermissionDeniedError);
    });

    test("a gateway missing from the org is not found, before the pool policy is checked", async () => {
      const gatewayAttachService = new FakeGatewayAttachService();
      gatewayAttachService.orgsRequiringPools.add(ORG_ID);
      const built = build({
        orgPermission: orgCan(Create, OrgPermissionGatewayActions.AttachGateways),
        licenseService: new FakeLicenseService().setPlan(ORG_ID, { gateway: true }),
        gateway: gatewayRead(false, gatewayAttachService)
      });

      const result = initiate(built, { gatewayId: "gw-1" });

      await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
      await expect(result).rejects.toThrow(getMissingGatewayMessage("gw-1"));
      expect(gatewayAttachService.calls).toEqual([]);
    });

    test("an attachable gateway is accepted", async () => {
      const built = build({
        orgPermission: orgCan(Create, OrgPermissionGatewayActions.AttachGateways),
        licenseService: new FakeLicenseService().setPlan(ORG_ID, { gateway: true }),
        gateway: gatewayRead(true)
      });

      const { state } = await initiate(built, { gatewayId: "gw-1" });

      expect(decodeState(state)).toMatchObject({ gatewayId: "gw-1", gatewayPoolId: null });
    });

    test("an individual gateway is refused when the org requires gateway pools", async () => {
      const gatewayAttachService = new FakeGatewayAttachService();
      gatewayAttachService.orgsRequiringPools.add(ORG_ID);
      const built = build({
        orgPermission: orgCan(Create, OrgPermissionGatewayActions.AttachGateways),
        licenseService: new FakeLicenseService().setPlan(ORG_ID, { gateway: true }),
        gateway: gatewayRead(true, gatewayAttachService)
      });

      const result = initiate(built, { gatewayId: "gw-1" });

      await expect(result).rejects.toBeInstanceOf(RuleViolationError);
      await expect(result).rejects.toThrow("Your organization requires resources to connect through a gateway pool.");
      expect(gatewayAttachService.calls).toEqual([
        { method: "assertIndividualGatewayAllowed", input: { orgId: ORG_ID, gatewayId: "gw-1" } }
      ]);
    });

    // GitHub has already created the app by the time the callback arrives, so refusing there would only strand it.
    test("the callback does not re-check the pool policy for a state issued before it was turned on", async () => {
      const gatewayAttachService = new FakeGatewayAttachService();
      const built = build({
        orgPermission: orgCan(Create, OrgPermissionGatewayActions.AttachGateways),
        licenseService: new FakeLicenseService().setPlan(ORG_ID, { gateway: true }),
        gateway: gatewayRead(true, gatewayAttachService)
      });
      const { state } = await initiate(built, { gatewayId: "gw-1" });
      gatewayAttachService.orgsRequiringPools.add(ORG_ID);

      await callback(built, state).result;

      expect(gatewayAttachService.calls).toHaveLength(1);
      expect(built.providers.convertGitHubAppManifest).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayId: "gw-1" })
      );
    });

    test("a pool goes through resolveAttachableGatewayFromPool", async () => {
      const resolveAttachableGatewayFromPool = vi.fn(async () => ({}) as never);
      const built = build({
        orgPermission: orgCreate,
        gateway: { gatewayAttachService: { resolveAttachableGatewayFromPool } as never }
      });

      await initiate(built, { gatewayPoolId: "pool-1" });

      expect(resolveAttachableGatewayFromPool).toHaveBeenCalledWith({ poolId: "pool-1", orgId: ORG_ID, actor });
    });
  });

  test("returns a state that carries who started it", async () => {
    const built = build({ orgPermission: orgCreate });

    const { state } = await initiate(built, {
      githubOrg: "acme",
      githubHost: "ghe.example.com",
      gatewayPoolId: undefined
    });

    const claims = decodeState(state);
    expect(claims).toMatchObject({
      orgId: ORG_ID,
      projectId: null,
      actorId: principal.id,
      actorType: ActorType.USER,
      authMethod: AuthMethod.EMAIL,
      name: "my-app",
      instanceType: "cloud",
      githubOrg: "acme",
      githubHost: "ghe.example.com",
      installState: "install-state"
    });
    // The state goes through GitHub's redirect, signed but readable.
    expect(claims).not.toHaveProperty("username");
    expect(claims).not.toHaveProperty("email");
    expect(claims.exp - (claims as { iat?: number }).iat!).toBe(600);
    expect(() => crypto.jwt().verify(state, AUTH_SECRET)).not.toThrow();
  });

  test("a cloud org app manifest has Codespaces permissions and the org's action URL", async () => {
    const built = build({ orgPermission: orgCreate });

    const { manifest, githubActionUrl } = await initiate(built, { githubOrg: "ac me/inc" });

    expect(githubActionUrl).toBe("https://github.com/organizations/ac%20me%2Finc/settings/apps/new");
    expect(manifest).toEqual({
      name: "my-app",
      url: "https://app.example.com",
      redirect_url: "https://app.example.com/api/v1/github-apps/manifest/callback",
      callback_urls: ["https://app.example.com/organization/app-connections/github/oauth/callback"],
      description: "Infisical GitHub App Connection",
      public: false,
      request_oauth_on_install: true,
      default_permissions: {
        metadata: "read",
        secrets: "write",
        environments: "write",
        actions: "read",
        organization_secrets: "write",
        dependabot_secrets: "write",
        organization_dependabot_secrets: "write",
        codespaces_secrets: "write",
        organization_codespaces_secrets: "write"
      },
      default_events: []
    });
  });

  test("an Enterprise Server manifest has no Codespaces permissions and the personal action URL on its host", async () => {
    const built = build({ orgPermission: orgCreate });

    const { manifest, githubActionUrl } = await initiate(built, {
      instanceType: "server",
      githubHost: "ghe.example.com"
    });

    expect(githubActionUrl).toBe("https://ghe.example.com/settings/apps/new");
    expect(Object.keys(manifest.default_permissions)).not.toContain("codespaces_secrets");
    expect(Object.keys(manifest.default_permissions)).not.toContain("organization_codespaces_secrets");
  });

  test("an identity's state has no sign-in method", async () => {
    const built = build({ orgPermission: orgCreate });
    const identityActor = actorContext({
      principal: { type: ActorType.IDENTITY, id: "identity-1", name: "deployer", isInstanceAdmin: false },
      org: actorOrg({ id: ORG_ID })
    });

    const { state } = await initiate(built, {}, identityActor);

    expect(decodeState(state)).toMatchObject({ actorType: ActorType.IDENTITY, authMethod: null });
  });
});

describe("handleManifestCallback", () => {
  const orgCreate = orgCan(Create);

  const claimWorks = async (built: ReturnType<typeof build>, jti: string) => {
    const claimed = await built.gitHubManifestClaimCache.claimState(jti, 60);
    if (claimed) await built.gitHubManifestClaimCache.releaseState(jti);
    return claimed;
  };

  test("registers the app and returns where to send the user", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built, { installState: "a b&c" });
    const createCipherPair = vi.spyOn(built.kmsDataKeyService, "createCipherPairWithDataKey");

    const { result, sessionActorFor } = callback(built, state);
    const { redirectUrl, gitHubApp, actor: resultActor } = await result;

    expect(sessionActorFor).toHaveBeenCalledWith(
      {
        type: ActorType.USER,
        id: principal.id,
        username: "ada",
        email: "ada@example.com",
        authMethod: AuthMethod.EMAIL,
        isSuperAdmin: false
      },
      ORG_ID
    );
    expect(resultActor).toBe(actor);
    expect(gitHubApp).toMatchObject({ name: "my-app", appId: "42", slug: "my-app", owner: "acme", connectionCount: 0 });
    const stored = built.state.gitHubApps.get(gitHubApp.id!);
    expect(stored?.encryptedClientSecret.toString()).toBe("client-secret");
    expect(stored?.encryptedPrivateKey.toString()).toBe("private-key");
    expect(createCipherPair).toHaveBeenCalledTimes(1);

    const url = new URL(redirectUrl);
    expect(url.origin + url.pathname).toBe(
      `https://app.example.com/organizations/${ORG_ID}/app-connections/github/manifest/callback`
    );
    expect(url.searchParams.get("gitHubAppId")).toBe(gitHubApp.id);
    expect(url.searchParams.get("slug")).toBe("my-app");
    expect(url.searchParams.get("installState")).toBe("a b&c");
    expect(redirectUrl).toContain("installState=a+b%26c");
    expect(url.searchParams.get("instanceType")).toBe("cloud");
    expect(url.searchParams.has("host")).toBe(false);
    expect(built.providers.convertGitHubAppManifest).toHaveBeenCalledWith({
      code: "the-code",
      host: null,
      instanceType: "cloud",
      gatewayId: null,
      gatewayPoolId: null,
      orgId: ORG_ID,
      projectId: null
    });
  });

  test("sends the host along when one is set", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built, { githubHost: "ghe.example.com", instanceType: "server" });

    const { redirectUrl, gitHubApp } = await callback(built, state).result;

    expect(new URL(redirectUrl).searchParams.get("host")).toBe("ghe.example.com");
    expect(gitHubApp.host).toBe("ghe.example.com");
    expect(built.providers.convertGitHubAppManifest).toHaveBeenCalledWith(
      expect.objectContaining({ host: "ghe.example.com", instanceType: "server" })
    );
  });

  test("refuses without SITE_URL", async () => {
    const built = build({ gitHubAppsConfig: { siteUrl: undefined } });

    await expect(callback(built, signState({})).result).rejects.toThrow("SITE_URL is not configured.");
  });

  test.each([
    ["expired", () => signState({}, AUTH_SECRET, -10)],
    ["signed with another secret", () => signState({}, "another-secret")],
    ["not a token", () => "garbage"],
    ["without jti", () => signState({ jti: undefined })]
  ])("a state that is %s is refused", async (_, makeState) => {
    const built = build({ orgPermission: orgCreate });

    const { result, sessionActorFor } = callback(built, makeState());

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Invalid or expired GitHub manifest state. Please try again.");
    expect(sessionActorFor).not.toHaveBeenCalled();
  });

  test("a state without an expiry is refused", async () => {
    const built = build({ orgPermission: orgCreate });
    const noExpiry = crypto
      .jwt()
      .sign({ jti: "jti-1", orgId: ORG_ID, actorType: ActorType.USER, actorId: principal.id }, AUTH_SECRET);

    await expect(callback(built, noExpiry).result).rejects.toThrow("Invalid or expired GitHub manifest state.");
  });

  test("a non-user actor is refused as 'Get permission', and the state is released", async () => {
    const built = build({ orgPermission: orgCreate });
    const state = signState({ actorType: ActorType.IDENTITY });

    const { result, sessionActorFor } = callback(built, state);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({ message: "Invalid actor provided", name: "Get permission" });
    expect(sessionActorFor).not.toHaveBeenCalled();
    expect(await claimWorks(built, decodeState(state).jti)).toBe(true);
  });

  test("a user who no longer exists is refused as 'Get permission', and the state is released", async () => {
    const built = build({ orgPermission: orgCreate, users: [] });
    const state = signState({});

    const { result, sessionActorFor } = callback(built, state);

    await expect(result).rejects.toMatchObject({ message: "Invalid actor provided", name: "Get permission" });
    expect(sessionActorFor).not.toHaveBeenCalled();
    expect(await claimWorks(built, decodeState(state).jti)).toBe(true);
  });

  test("a state from the previous release is read by its actorId, not the username and email it carries", async () => {
    const built = build({ orgPermission: orgCreate, users: [accountOf({ superAdmin: true })] });
    const state = signState({ username: "stale", email: "stale@example.com" });

    const { result, sessionActorFor } = callback(built, state);
    await result;

    expect(sessionActorFor).toHaveBeenCalledWith(
      expect.objectContaining({ id: principal.id, username: "ada", email: "ada@example.com", isSuperAdmin: true }),
      ORG_ID
    );
  });

  test("a user without an email or sign-in method reaches the session with null for both", async () => {
    const built = build({ orgPermission: orgCreate, users: [accountOf({ email: null })] });
    const state = signState({ authMethod: undefined });

    const { result, sessionActorFor } = callback(built, state);
    await result;

    expect(sessionActorFor).toHaveBeenCalledWith(expect.objectContaining({ email: null, authMethod: null }), ORG_ID);
  });

  test("a user the session refuses releases the state", async () => {
    const built = build({ orgPermission: orgCreate });
    const state = signState({});
    const sessionActorFor = vi.fn(async () => {
      throw new PermissionDeniedError({ message: "no session" });
    });

    await expect(callback(built, state, sessionActorFor).result).rejects.toBeInstanceOf(PermissionDeniedError);

    expect(await claimWorks(built, decodeState(state).jti)).toBe(true);
    expect(built.providers.convertGitHubAppManifest).not.toHaveBeenCalled();
  });

  test("a user without Create is refused before GitHub is called", async () => {
    const built = build({ orgPermission: orgCan(Read) });
    const state = signState({});

    await expect(callback(built, state).result).rejects.toBeInstanceOf(PermissionDeniedError);

    expect(built.providers.convertGitHubAppManifest).not.toHaveBeenCalled();
    expect(await claimWorks(built, decodeState(state).jti)).toBe(true);
  });

  test("a state can be used once", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built);
    await callback(built, state).result;

    const second = callback(built, state).result;

    await expect(second).rejects.toBeInstanceOf(RuleViolationError);
    await expect(second).rejects.toThrow(
      "This GitHub manifest registration link has already been used. Please try again."
    );
    expect(built.providers.convertGitHubAppManifest).toHaveBeenCalledTimes(1);
  });

  test("a name taken meanwhile is refused", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built);
    await seedApp(built);

    await expect(callback(built, state).result).rejects.toThrow(
      'A GitHub App with name "my-app" already exists in this organization.'
    );
    expect(built.providers.convertGitHubAppManifest).not.toHaveBeenCalled();
  });

  test("a refused host is refused", async () => {
    const built = build({
      orgPermission: orgCreate,
      providers: {
        assertGitHubHostAllowed: () => {
          throw new RuleViolationError({ message: "host refused" });
        }
      }
    });
    const state = signState({ githubHost: "ghe.example.com" });

    await expect(callback(built, state).result).rejects.toThrow("host refused");
    expect(built.providers.convertGitHubAppManifest).not.toHaveBeenCalled();
  });

  test("a name being registered elsewhere is refused, and the state is released", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built);
    await built.gitHubManifestClaimCache.claimName({ orgId: ORG_ID, projectId: null }, "my-app");

    const { result } = callback(built, state);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      'A GitHub App with name "my-app" is already being registered in this organization.'
    );
    expect(built.providers.convertGitHubAppManifest).not.toHaveBeenCalled();
    expect(await claimWorks(built, decodeState(state).jti)).toBe(true);
  });

  test("a failed exchange releases the state and the name", async () => {
    const built = build({
      orgPermission: orgCreate,
      providers: {
        convertGitHubAppManifest: async () => {
          throw new RuleViolationError({ message: "Failed to exchange GitHub App manifest code." });
        }
      }
    });
    const { state } = await initiate(built);

    await expect(callback(built, state).result).rejects.toThrow("Failed to exchange GitHub App manifest code.");

    expect(await claimWorks(built, decodeState(state).jti)).toBe(true);
    expect(await built.gitHubManifestClaimCache.claimName({ orgId: ORG_ID, projectId: null }, "my-app")).toBe(true);
    expect(built.state.gitHubApps.size).toBe(0);
  });

  test("once GitHub has handed out the app, a failed insert keeps the state spent but frees the name", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built);
    built.stores.gitHubAppStore.insertIfNameFree = vi.fn(async () => {
      throw new Error("database down");
    });

    await expect(callback(built, state).result).rejects.toThrow("database down");

    expect(await claimWorks(built, decodeState(state).jti)).toBe(false);
    expect(await built.gitHubManifestClaimCache.claimName({ orgId: ORG_ID, projectId: null }, "my-app")).toBe(true);
  });

  test("losing the name race says where the duplicate app is on GitHub", async () => {
    const built = build({ orgPermission: orgCreate });
    const { state } = await initiate(built);
    built.stores.gitHubAppStore.insertIfNameFree = vi.fn(async () => null);

    const { result } = callback(built, state);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      'A GitHub App with name "my-app" already exists in this organization. Note: a duplicate app was still created on GitHub (https://github.com/apps/my-app). Please delete it from your GitHub app settings.'
    );
    expect(await claimWorks(built, decodeState(state).jti)).toBe(false);
  });

  test("a project app is created with the project's permissions and key", async () => {
    const built = build({ projectPermission: projectCan("Create") });
    const { state } = await initiate(built, { projectId: PROJECT_ID });

    const { gitHubApp } = await callback(built, state).result;

    expect(gitHubApp.projectId).toBe(PROJECT_ID);
  });
});
