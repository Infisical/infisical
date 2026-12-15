import { describe, expect, test, vi } from "vitest";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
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

import { ADCS_KERBEROS_GATEWAY_POOL_FILTER } from "../../clients/adcs/client";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ADCSConnectionMethod } from "../../models/providers/adcs/adcs-connection-enums";
import { KubernetesConnectionMethod } from "../../models/providers/kubernetes/kubernetes-connection-enums";
import { buildAppConnections, PermissionCheckReached } from "../../testing/build-app-connections";
import { TAppConnectionsService } from "./service";

const ORG_ID = "0b9c1d6e-2f0a-4c57-8e0b-6a2f7f3f5a11";
const CONNECTION_ID = "5d2f8a34-91c7-4e6b-b0a2-3c9e7d1f4b62";

const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: ORG_ID }) });

const orgAbility = (...actions: (OrgPermissionAppConnectionActions | OrgPermissionGatewayActions)[]) =>
  Permission.fromRules({
    rules: actions.map((action) => ({
      action,
      subject: Object.values(OrgPermissionGatewayActions).includes(action as OrgPermissionGatewayActions)
        ? OrgPermissionSubjects.Gateway
        : OrgPermissionSubjects.AppConnections
    }))
  });

const build = (
  connection: Parameters<ReturnType<typeof buildAppConnections>["state"]["seed"]>[0] | Record<string, unknown>,
  options: Parameters<typeof buildAppConnections>[0] = {}
) => {
  const built = buildAppConnections(options);
  built.state.seed({
    id: CONNECTION_ID,
    app: AppConnectionProvider.AWS,
    orgId: ORG_ID,
    ...connection
  } as Parameters<typeof built.state.seed>[0]);
  return built;
};

type TBuilt = ReturnType<typeof build>;

const CALLS: [string, (built: TBuilt) => Promise<unknown>][] = [
  [
    "findAppConnectionById",
    (b) => b.appConnectionsService.findAppConnectionById(AppConnectionProvider.AWS, CONNECTION_ID, actor)
  ],
  [
    "updateAppConnection",
    (b) =>
      b.appConnectionsService.updateAppConnection(AppConnectionProvider.AWS, { connectionId: CONNECTION_ID }, actor)
  ],
  [
    "deleteAppConnection",
    (b) => b.appConnectionsService.deleteAppConnection(AppConnectionProvider.AWS, CONNECTION_ID, actor)
  ],
  ["connect", (b) => b.connectionAccessService.connect(AppConnectionProvider.AWS, CONNECTION_ID, actor)],
  [
    "connectForProject",
    (b) =>
      b.connectionAccessService.connectForProject(
        AppConnectionProvider.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
  ],
  [
    "findAppConnectionUsageById",
    (b) => b.appConnectionsService.findAppConnectionUsageById(AppConnectionProvider.AWS, CONNECTION_ID, actor)
  ],
  [
    "triggerCredentialRotation",
    (b) =>
      b.appConnectionsService.triggerCredentialRotation(
        { app: AppConnectionProvider.AWS, connectionId: CONNECTION_ID },
        actor
      )
  ]
];

describe("app connection in another org reads as missing", () => {
  test.each(CALLS)("%s: org-level connection in another org", async (_, call) => {
    const result = call(build({ orgId: "org-2", projectId: null }));

    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(`Could not find App Connection with ID ${CONNECTION_ID}`);
  });

  test.each(CALLS)("%s: project connection in another org", async (_, call) => {
    await expect(call(build({ orgId: "org-2", projectId: "proj-2" }))).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test.each(CALLS)("%s: connection in the caller's org still reaches the permission check", async (_, call) => {
    await expect(call(build({ projectId: null }))).rejects.toBeInstanceOf(PermissionCheckReached);
  });
});

describe("connectForProject refuses connections the caller cannot use", () => {
  const canConnectOrg = orgAbility(OrgPermissionAppConnectionActions.Connect);
  const canConnectProject = Permission.fromRules({
    rules: [{ action: ProjectPermissionAppConnectionActions.Connect, subject: ProjectPermissionSub.AppConnections }]
  });
  const connectFor = (built: TBuilt, provider = AppConnectionProvider.AWS) =>
    built.connectionAccessService.connectForProject(
      provider,
      { connectionId: CONNECTION_ID, projectId: "proj-1" },
      actor
    );

  test("org connection without Connect permission", async () => {
    await expect(connectFor(build({}, { orgPermission: Permission.none() }))).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });

  test("project connection without Connect permission", async () => {
    await expect(
      connectFor(build({ projectId: "proj-1" }, { projectPermission: Permission.none() }))
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("project connection from another project, even with Connect there", async () => {
    const result = connectFor(build({ projectId: "proj-2" }, { projectPermission: canConnectProject }));

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/from project with ID "proj-2" to project with ID "proj-1"/);
  });

  test("project connection in the same project with Connect passes", async () => {
    await expect(
      connectFor(build({ projectId: "proj-1" }, { projectPermission: canConnectProject }))
    ).resolves.toMatchObject({ id: CONNECTION_ID, projectId: "proj-1" });
  });

  test("org connection with Connect passes", async () => {
    await expect(connectFor(build({}, { orgPermission: canConnectOrg }))).resolves.toMatchObject({
      id: CONNECTION_ID
    });
  });

  test("connection of the wrong type, even with Connect", async () => {
    await expect(
      connectFor(build({}, { orgPermission: canConnectOrg }), AppConnectionProvider.Venafi)
    ).rejects.toBeInstanceOf(RuleViolationError);
  });
});

describe("pool validation runs only on members that support the connection's method", () => {
  const POOL_ID = "8f0c3a8e-5b1d-4d6e-9c2a-1e7f4b6d2a90";
  const KERBEROS_CREDENTIALS = {
    host: "ca01.corp.example.com",
    username: "svc-pki",
    password: "s3cret-pass",
    realm: "CORP.EXAMPLE.COM"
  };
  // Lets a test stop once validation has picked its pool filter.
  const validationReached = new Error("validation reached");

  const buildOnPool = (connection: Record<string, unknown> = {}) => {
    const runWithPoolFailover = vi.fn(async () => {
      throw validationReached;
    });
    const built = build(
      { gatewayPoolId: POOL_ID, ...connection },
      {
        orgPermission: orgAbility(OrgPermissionAppConnectionActions.Create, OrgPermissionAppConnectionActions.Edit),
        gateway: {
          gatewayRoutingService: { runWithPoolFailover } as never,
          gatewayAttachService: { resolveAttachableGatewayFromPool: vi.fn() } as never
        }
      }
    );
    return { service: built.appConnectionsService, runWithPoolFailover };
  };

  const createOnPool = (
    service: TAppConnectionsService,
    app: AppConnectionProvider,
    method: string,
    credentials: unknown
  ) =>
    service.createAppConnection(
      { name: "conn", app, method, credentials, gatewayPoolId: POOL_ID } as unknown as Parameters<
        TAppConnectionsService["createAppConnection"]
      >[0],
      actor
    );

  test("create: ADCS Kerberos passes the Kerberos filter", async () => {
    const { service, runWithPoolFailover } = buildOnPool();

    await expect(
      createOnPool(service, AppConnectionProvider.ADCS, ADCSConnectionMethod.Kerberos, KERBEROS_CREDENTIALS)
    ).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith(
      { poolId: POOL_ID, ...ADCS_KERBEROS_GATEWAY_POOL_FILTER },
      expect.any(Function)
    );
  });

  test.each([
    [AppConnectionProvider.ADCS, ADCSConnectionMethod.UsernamePassword],
    [AppConnectionProvider.LDAP, "simple-bind"]
  ])("create: %s %s passes no filter", async (app, method) => {
    const { service, runWithPoolFailover } = buildOnPool();

    await expect(createOnPool(service, app, method, {})).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith({ poolId: POOL_ID }, expect.any(Function));
  });

  test("update: ADCS Kerberos passes the Kerberos filter", async () => {
    const { service, runWithPoolFailover } = buildOnPool({
      app: AppConnectionProvider.ADCS,
      method: ADCSConnectionMethod.Kerberos
    });

    await expect(
      service.updateAppConnection(
        AppConnectionProvider.ADCS,
        { connectionId: CONNECTION_ID, credentials: KERBEROS_CREDENTIALS } as Parameters<
          TAppConnectionsService["updateAppConnection"]
        >[1],
        actor
      )
    ).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith(
      { poolId: POOL_ID, ...ADCS_KERBEROS_GATEWAY_POOL_FILTER },
      expect.any(Function)
    );
  });

  test("update: ADCS NTLM passes no filter", async () => {
    const { service, runWithPoolFailover } = buildOnPool({
      app: AppConnectionProvider.ADCS,
      method: ADCSConnectionMethod.UsernamePassword
    });

    await expect(
      service.updateAppConnection(
        AppConnectionProvider.ADCS,
        {
          connectionId: CONNECTION_ID,
          credentials: { host: "ca01.corp.example.com", username: "CORP\\svc-pki", password: "s3cret-pass" }
        } as Parameters<TAppConnectionsService["updateAppConnection"]>[1],
        actor
      )
    ).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith({ poolId: POOL_ID }, expect.any(Function));
  });
});

describe("deleteAppConnection", () => {
  const canDelete = { orgPermission: orgAbility(OrgPermissionAppConnectionActions.Delete) };
  const remove = (built: TBuilt, id = CONNECTION_ID) =>
    built.appConnectionsService.deleteAppConnection(AppConnectionProvider.AWS, id, actor);

  test("deletes the connection after its guards, under the row lock", async () => {
    const built = build({}, canDelete);

    await expect(remove(built)).resolves.toMatchObject({ id: CONNECTION_ID });
    expect(built.state.calls).toEqual(["lock", "external-ca-guard", "delete"]);
    expect(built.state.connections.has(CONNECTION_ID)).toBe(false);
  });

  test("refuses to delete a connection an external CA validates domains through", async () => {
    const built = build({}, canDelete);
    built.stores.connectionUsageStore.dnsZoneCas.push({ type: "digicert", connectionId: CONNECTION_ID });

    const result = remove(built);
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/external certificate authorities validate domains in DNS zones linked/);
    expect(built.state.connections.has(CONNECTION_ID)).toBe(true);
  });

  test("refuses to delete a connection a pending request still has DNS validation records on", async () => {
    const built = build({}, canDelete);
    built.stores.connectionUsageStore.certificateRequests.push(
      ...["request-1"].map((id) => ({ id, status: "pending_validation", dcvConnectionId: CONNECTION_ID }))
    );

    await expect(remove(built)).rejects.toThrow(
      /a pending certificate request still has DNS validation records created through it \(request-1\)/
    );
    expect(built.state.connections.has(CONNECTION_ID)).toBe(true);
  });

  test("names three pending requests and says there are more", async () => {
    const built = build({}, canDelete);
    built.stores.connectionUsageStore.certificateRequests.push(
      ...["r1", "r2", "r3", "r4", "r5"].map((id) => ({
        id,
        status: "pending_validation",
        dcvConnectionId: CONNECTION_ID
      }))
    );

    await expect(remove(built)).rejects.toThrow(/created through it \(r1, r2, r3, and more\)/);
  });

  test("checks linked external CA DNS zones by the stored connection ID, not the spelling in the request", async () => {
    const built = build({}, canDelete);
    built.stores.connectionUsageStore.dnsZoneCas.push({ type: "digicert", connectionId: CONNECTION_ID });

    await expect(remove(built, CONNECTION_ID.toUpperCase())).rejects.toBeInstanceOf(RuleViolationError);
    expect(built.state.connections.has(CONNECTION_ID)).toBe(true);
  });

  test("refuses a SentinelOne connection a PAM account template checks devices with", async () => {
    const built = build({ app: AppConnectionProvider.SentinelOne }, canDelete);
    built.stores.connectionUsageStore.devicePostureTemplates.push(
      { name: "prod-db", connectionId: CONNECTION_ID },
      { name: "prod-ssh", connectionId: CONNECTION_ID }
    );

    await expect(
      built.appConnectionsService.deleteAppConnection(AppConnectionProvider.SentinelOne, CONNECTION_ID, actor)
    ).rejects.toThrow(/the PAM account templates prod-db, prod-ssh check devices with it/);
  });
});

const kubernetesOptions = (getPlatformConnectionDetailsByGatewayId = vi.fn(async () => undefined)) => ({
  options: {
    orgPermission: orgAbility(OrgPermissionAppConnectionActions.Edit, OrgPermissionGatewayActions.AttachGateways),
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { gateway: true }),
    gateway: {
      gatewayConnectionService: { getPlatformConnectionDetailsByGatewayId } as never,
      gatewayReadService: { findGatewayById: vi.fn(async () => ({ id: "gw-2" })) } as never,
      gatewayAttachService: { assertIndividualGatewayAllowed: vi.fn(async () => undefined) } as never
    }
  },
  getPlatformConnectionDetailsByGatewayId
});

describe("a connection that authenticates as its gateway", () => {
  const buildKubernetes = () => {
    const { options, getPlatformConnectionDetailsByGatewayId } = kubernetesOptions();
    const built = build(
      {
        app: AppConnectionProvider.Kubernetes,
        method: KubernetesConnectionMethod.GatewayServiceAccount,
        name: "prod-cluster",
        gatewayId: "gw-1"
      },
      options
    );
    return { service: built.appConnectionsService, getPlatformConnectionDetailsByGatewayId };
  };

  test("cannot be created without a gateway", async () => {
    const { service } = buildKubernetes();

    const result = service.createAppConnection(
      {
        name: "prod-cluster",
        app: AppConnectionProvider.Kubernetes,
        method: KubernetesConnectionMethod.GatewayServiceAccount,
        credentials: {}
      } as Parameters<typeof service.createAppConnection>[0],
      actor
    );
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connections that use the Gateway Service Account method authenticate as their gateway. Set gatewayId or gatewayPoolId."
    );
  });

  test("cannot have its gateway removed", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildKubernetes();

    const result = service.updateAppConnection(
      AppConnectionProvider.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: null },
      actor
    );
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connection 'prod-cluster' uses the Gateway Service Account method, which authenticates as its gateway"
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });

  test("validates a different gateway even when no credentials are sent", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildKubernetes();

    // The fake gateway service knows no gateways, so hitting it proves validation ran.
    await expect(
      service.updateAppConnection(
        AppConnectionProvider.Kubernetes,
        { connectionId: CONNECTION_ID, gatewayId: "gw-2" },
        actor
      )
    ).rejects.toThrow();
    expect(getPlatformConnectionDetailsByGatewayId).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayId: "gw-2" })
    );
  });

  test("is not validated again when the gateway stays the same", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildKubernetes();

    await service.updateAppConnection(
      AppConnectionProvider.Kubernetes,
      { connectionId: CONNECTION_ID, description: "prod" },
      actor
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });
});

describe("a connection whose credentials go to its gateway", () => {
  const NEW_CREDENTIALS = { url: "https://k8s.example.com:6443", token: "new-token" };
  // Accepts anything. Set the hook to change the stored row mid "validation".
  const validation: { whileValidating?: () => void } = {};

  const buildToken = () => {
    const { options, getPlatformConnectionDetailsByGatewayId } = kubernetesOptions();
    const built = build(
      {
        app: AppConnectionProvider.Kubernetes,
        method: KubernetesConnectionMethod.ServiceAccountToken,
        name: "staging-cluster",
        gatewayId: "gw-1"
      },
      {
        ...options,
        providers: {
          validateCredentials: async () => {
            validation.whileValidating?.();
            return NEW_CREDENTIALS;
          }
        }
      }
    );
    const moveToAnotherGateway = () => {
      const stored = built.state.connections.get(CONNECTION_ID)!;
      built.state.connections.set(CONNECTION_ID, { ...stored, gatewayId: "gw-2" });
    };
    return {
      ...built,
      service: built.appConnectionsService,
      getPlatformConnectionDetailsByGatewayId,
      moveToAnotherGateway
    };
  };

  const withValidatedCredentials = async <T>(whileValidating: (() => void) | undefined, run: () => Promise<T>) => {
    validation.whileValidating = whileValidating;
    try {
      return await run();
    } finally {
      validation.whileValidating = undefined;
    }
  };

  test("needs the credentials again to move to another gateway", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildToken();

    const result = service.updateAppConnection(
      AppConnectionProvider.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: "gw-2" },
      actor
    );
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connection 'staging-cluster' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again"
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });

  test("saves an update that keeps the gateway without asking for the credentials", async () => {
    const { service, state } = buildToken();

    await service.updateAppConnection(
      AppConnectionProvider.Kubernetes,
      { connectionId: CONNECTION_ID, description: "staging" },
      actor
    );
    expect(state.connections.get(CONNECTION_ID)).toMatchObject({ description: "staging", gatewayId: "gw-1" });
  });

  test("refuses new credentials when the gateway moved while they were being validated", async () => {
    const { service, state, moveToAnotherGateway } = buildToken();

    await withValidatedCredentials(moveToAnotherGateway, async () => {
      const result = service.updateAppConnection(
        AppConnectionProvider.Kubernetes,
        { connectionId: CONNECTION_ID, credentials: NEW_CREDENTIALS },
        actor
      );
      await expect(result).rejects.toBeInstanceOf(RuleViolationError);
      await expect(result).rejects.toThrow(
        "Kubernetes Connection 'staging-cluster' moved to another gateway or gateway pool while this update was being saved"
      );
    });
    expect(state.connections.get(CONNECTION_ID)?.encryptedCredentials.toString()).toBe("{}");
  });

  test("refuses an update that resends the old gateway after the connection moved", async () => {
    const { service, state, moveToAnotherGateway } = buildToken();
    state.beforeLock = moveToAnotherGateway;

    await expect(
      service.updateAppConnection(
        AppConnectionProvider.Kubernetes,
        { connectionId: CONNECTION_ID, gatewayId: "gw-1", description: "staging" },
        actor
      )
    ).rejects.toThrow("moved to another gateway or gateway pool while this update was being saved");
    expect(state.connections.get(CONNECTION_ID)?.description).toBeNull();
  });

  test("keeps new credentials when the gateway stayed the same", async () => {
    const { service, state } = buildToken();

    await withValidatedCredentials(undefined, () =>
      service.updateAppConnection(
        AppConnectionProvider.Kubernetes,
        { connectionId: CONNECTION_ID, credentials: NEW_CREDENTIALS },
        actor
      )
    );
    expect(state.calls.filter((call) => call === "lock")).toHaveLength(1);
    expect(JSON.parse(state.connections.get(CONNECTION_ID)!.encryptedCredentials.toString())).toEqual(NEW_CREDENTIALS);
  });

  test("cannot be created without a gateway", async () => {
    const { service } = buildToken();

    const result = service.createAppConnection(
      {
        name: "staging-cluster",
        app: AppConnectionProvider.Kubernetes,
        method: KubernetesConnectionMethod.ServiceAccountToken,
        credentials: { url: "https://k8s.example.com:6443", token: "service-account-token" }
      } as Parameters<typeof service.createAppConnection>[0],
      actor
    );
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it."
    );
  });

  test("refuses to remove the gateway, because the connection reaches the cluster through it", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildToken();

    const result = service.updateAppConnection(
      AppConnectionProvider.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: null },
      actor
    );
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connection 'staging-cluster' needs a gateway to reach the service it connects to. Select another gateway or gateway pool instead of removing it."
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });
});

describe("a project that does not exist", () => {
  const PROJECT_ID = "9a3e6c1b-7d24-4f8a-b5e0-2c4d8f1a6b37";

  test("createAppConnection refuses it as a bad request", async () => {
    const { appConnectionsService } = buildAppConnections({ orgPermission: orgAbility(), projectExists: false });

    const result = appConnectionsService.createAppConnection(
      { app: AppConnectionProvider.AWS, method: "access-key", name: "aws", projectId: PROJECT_ID } as never,
      actor
    );

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(`Could not find project with ID ${PROJECT_ID}`);
  });

  test("listAvailable refuses it as a bad request", async () => {
    const { connectionAccessService } = buildAppConnections({ orgPermission: orgAbility(), projectExists: false });

    const result = connectionAccessService.listAvailable(AppConnectionProvider.AWS, actor, PROJECT_ID);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(`Could not find project with ID ${PROJECT_ID}`);
  });
});

describe("findAppConnectionUsageById", () => {
  test("groups what uses the connection by project", async () => {
    const built = build({}, { orgPermission: orgAbility(OrgPermissionAppConnectionActions.Read) });
    const project = (id: string) => ({
      projectId: id,
      projectName: id,
      projectSlug: id,
      projectType: "secret-manager"
    });
    built.stores.connectionUsageStore.usageRows.push(
      { kind: "secretSyncs", connectionIds: [CONNECTION_ID], row: { id: "sync-1", name: "sync", ...project("p1") } },
      { kind: "secretRotations", connectionIds: [CONNECTION_ID], row: { id: "rot-1", name: "rot", ...project("p1") } },
      { kind: "dataSources", connectionIds: [CONNECTION_ID], row: { id: "ds-1", name: "ds", ...project("p2") } },
      { kind: "dataSources", connectionIds: ["another-connection"], row: { id: "ds-2", name: "ds", ...project("p3") } }
    );

    const usage = await built.appConnectionsService.findAppConnectionUsageById(
      AppConnectionProvider.AWS,
      CONNECTION_ID,
      actor
    );

    expect(usage).toEqual([
      {
        id: "p1",
        name: "p1",
        slug: "p1",
        type: "secret-manager",
        resources: {
          secretSyncs: [{ id: "sync-1", name: "sync" }],
          secretRotations: [{ id: "rot-1", name: "rot" }],
          dataSources: [],
          externalCas: []
        }
      },
      {
        id: "p2",
        name: "p2",
        slug: "p2",
        type: "secret-manager",
        resources: { secretSyncs: [], secretRotations: [], dataSources: [{ id: "ds-1", name: "ds" }], externalCas: [] }
      }
    ]);
  });
});
