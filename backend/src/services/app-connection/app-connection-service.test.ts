import { describe, expect, test, vi } from "vitest";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { ProjectPermissionAppConnectionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TRequestActor } from "@app/lib/types";

import { ADCS_KERBEROS_GATEWAY_POOL_FILTER, ADCSConnectionMethod } from "./adcs";
import { AppConnection } from "./app-connection-enums";
import { appConnectionServiceFactory } from "./app-connection-service";
import { KubernetesConnectionMethod } from "./kubernetes";
import { SshConnectionMethod } from "./ssh";
import { WinRMConnectionMethod } from "./winrm";

const validationOverride = vi.hoisted(() => ({
  result: undefined as unknown,
  gatewayIds: [] as (string | null | undefined)[]
}));

vi.mock("./app-connection-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./app-connection-fns")>();
  return {
    ...actual,
    validateAppConnectionCredentials: (...args: Parameters<typeof actual.validateAppConnectionCredentials>) => {
      if (validationOverride.result === undefined) return actual.validateAppConnectionCredentials(...args);
      validationOverride.gatewayIds.push((args[0] as { gatewayId?: string | null }).gatewayId);
      return Promise.resolve(validationOverride.result);
    }
  };
});

const ACTOR_ORG_ID = "org-1";
const CONNECTION_ID = "conn-1";

const actor = {
  type: ActorType.USER,
  id: "user-1",
  authMethod: AuthMethod.EMAIL,
  orgId: ACTOR_ORG_ID,
  rootOrgId: ACTOR_ORG_ID,
  parentOrgId: ACTOR_ORG_ID,
  principal: {
    type: ActorType.USER,
    id: "user-1",
    username: "user",
    email: null,
    authMethod: AuthMethod.EMAIL,
    isSuperAdmin: false
  },
  org: {
    id: ACTOR_ORG_ID,
    name: "org",
    rootOrgId: ACTOR_ORG_ID,
    parentOrgId: ACTOR_ORG_ID,
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  },
  plan: async () => ({})
} as unknown as TRequestActor;

class PermissionReached extends Error {}

const buildService = (
  connection: { orgId: string; projectId: string | null; app?: AppConnection } & Record<string, unknown>,
  abilities: { org?: unknown; project?: unknown } = {},
  extraDeps: Record<string, unknown> = {}
) => {
  const orgPermissionService = {
    getOrgPermission: vi.fn(async () => {
      if (!abilities.org) throw new PermissionReached();
      return abilities.org;
    })
  };
  const projectPermissionService = {
    getProjectPermission: vi.fn(async () => {
      if (!abilities.project) throw new PermissionReached();
      return abilities.project;
    })
  };

  const connectionRowLock = vi.fn();
  // sealKnexTransaction only accepts an object that looks like a Knex transaction.
  const connectionRowTx = { raw: vi.fn(), executionPromise: Promise.resolve() };

  const storedRow = {
    id: CONNECTION_ID,
    app: AppConnection.AWS,
    encryptedCredentials: Buffer.from("{}"),
    ...connection
  };

  const appConnectionDAL = {
    findById: vi.fn(async () => storedRow),
    updateById: vi.fn(async (_id: string, changes: Record<string, unknown>) => ({
      ...storedRow,
      ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))
    })),
    deleteById: vi.fn(),
    lockByIdForUpdate: vi.fn(async () => {
      connectionRowLock();
      return { id: CONNECTION_ID };
    }),
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(connectionRowTx))
  };

  // Stores credentials as plain JSON, so a test can read back what an update saved.
  const kmsDataKeyService = {
    createCipherPairWithDataKey: vi.fn(async () => ({
      encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
    })),
    within: () => kmsDataKeyService
  };

  const overrides: Record<string, unknown> = {
    appConnectionDAL,
    projectDAL: { findProjectById: vi.fn(async (id: string) => ({ id, type: "cert-manager" })) },
    kmsDataKeyService,
    orgPermissionService,
    projectPermissionService,
    licenseService: new FakeLicenseService(),
    ...extraDeps
  };

  const deps = new Proxy(overrides, {
    get: (target, key: string) => (key in target ? target[key] : new Proxy({}, { get: () => vi.fn() }))
  });

  const service = appConnectionServiceFactory(deps as unknown as Parameters<typeof appConnectionServiceFactory>[0]);
  return {
    service,
    orgPermissionService,
    projectPermissionService,
    appConnectionDAL,
    connectionRowLock,
    connectionRowTx
  };
};

type TService = ReturnType<typeof buildService>["service"];

const CALLS: [string, (service: TService) => Promise<unknown>][] = [
  ["findAppConnectionById", (s) => s.findAppConnectionById(AppConnection.AWS, CONNECTION_ID, actor)],
  ["updateAppConnection", (s) => s.updateAppConnection(AppConnection.AWS, { connectionId: CONNECTION_ID }, actor)],
  ["deleteAppConnection", (s) => s.deleteAppConnection(AppConnection.AWS, CONNECTION_ID, actor)],
  ["connectAppConnectionById", (s) => s.connectAppConnectionById(AppConnection.AWS, CONNECTION_ID, actor)],
  [
    "validateAppConnectionUsageById",
    (s) =>
      s.validateAppConnectionUsageById(AppConnection.AWS, { connectionId: CONNECTION_ID, projectId: "proj-1" }, actor)
  ],
  ["findAppConnectionUsageById", (s) => s.findAppConnectionUsageById(AppConnection.AWS, CONNECTION_ID, actor)],
  [
    "triggerCredentialRotation",
    (s) => s.triggerCredentialRotation({ app: AppConnection.AWS, connectionId: CONNECTION_ID }, actor)
  ]
];

describe("app connection in another org reads as missing", () => {
  test.each(CALLS)("%s: org-level connection in another org", async (_, call) => {
    const { service, orgPermissionService, projectPermissionService } = buildService({
      orgId: "org-2",
      projectId: null
    });

    const result = call(service);
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow(`Could not find App Connection with ID ${CONNECTION_ID}`);
    expect(orgPermissionService.getOrgPermission).not.toHaveBeenCalled();
    expect(projectPermissionService.getProjectPermission).not.toHaveBeenCalled();
  });

  test.each(CALLS)("%s: project connection in another org", async (_, call) => {
    const { service, orgPermissionService, projectPermissionService } = buildService({
      orgId: "org-2",
      projectId: "proj-2"
    });

    await expect(call(service)).rejects.toBeInstanceOf(NotFoundError);
    expect(orgPermissionService.getOrgPermission).not.toHaveBeenCalled();
    expect(projectPermissionService.getProjectPermission).not.toHaveBeenCalled();
  });

  test.each(CALLS)("%s: connection in the caller's org still reaches the permission check", async (_, call) => {
    const { service } = buildService({ orgId: ACTOR_ORG_ID, projectId: null });

    await expect(call(service)).rejects.toBeInstanceOf(PermissionReached);
  });
});

describe("validateAppConnectionUsageById refuses connections the caller cannot use", () => {
  const canConnectOrg = Permission.fromRules({
    rules: [{ action: OrgPermissionAppConnectionActions.Connect, subject: OrgPermissionSubjects.AppConnections }]
  });
  const canConnectProject = Permission.fromRules({
    rules: [{ action: ProjectPermissionAppConnectionActions.Connect, subject: ProjectPermissionSub.AppConnections }]
  });

  test("org connection without Connect permission", async () => {
    const { service } = buildService({ orgId: ACTOR_ORG_ID, projectId: null }, { org: Permission.none() });

    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("project connection without Connect permission", async () => {
    const { service } = buildService({ orgId: ACTOR_ORG_ID, projectId: "proj-1" }, { project: Permission.none() });

    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("project connection from another project, even with Connect there", async () => {
    const { service } = buildService({ orgId: ACTOR_ORG_ID, projectId: "proj-2" }, { project: canConnectProject });

    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).rejects.toThrow(BadRequestError);
    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).rejects.toThrow(/from project with ID "proj-2" to project with ID "proj-1"/);
  });

  test("project connection in the same project with Connect passes", async () => {
    const { service } = buildService({ orgId: ACTOR_ORG_ID, projectId: "proj-1" }, { project: canConnectProject });

    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).resolves.toMatchObject({ id: CONNECTION_ID, projectId: "proj-1" });
  });

  test("org connection with Connect passes", async () => {
    const { service } = buildService({ orgId: ACTOR_ORG_ID, projectId: null }, { org: canConnectOrg });

    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).resolves.toMatchObject({ id: CONNECTION_ID });
  });

  test("connection of the wrong type, even with Connect", async () => {
    const { service } = buildService(
      { orgId: ACTOR_ORG_ID, projectId: null, app: AppConnection.AWS },
      { org: canConnectOrg }
    );

    await expect(
      service.validateAppConnectionUsageById(
        AppConnection.Venafi,
        { connectionId: CONNECTION_ID, projectId: "proj-1" },
        actor
      )
    ).rejects.toThrow(BadRequestError);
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
  const canManageOrgConnections = Permission.fromRules({
    rules: [
      { action: OrgPermissionAppConnectionActions.Create, subject: OrgPermissionSubjects.AppConnections },
      { action: OrgPermissionAppConnectionActions.Edit, subject: OrgPermissionSubjects.AppConnections }
    ]
  });

  // Stands in for the gateway call, so a test can stop once validation has picked its pool filter.
  const validationReached = new Error("validation reached");

  const buildPoolService = (connection: Record<string, unknown> = {}) => {
    const runWithPoolFailover = vi.fn(async () => {
      throw validationReached;
    });
    const { service } = buildService(
      {
        orgId: ACTOR_ORG_ID,
        projectId: null,
        gatewayPoolId: POOL_ID,
        isPlatformManagedCredentials: false,
        ...connection
      },
      { org: canManageOrgConnections },
      { gatewayPoolService: { resolveAttachableGatewayFromPool: vi.fn(), runWithPoolFailover } }
    );
    return { service, runWithPoolFailover };
  };

  const createOnPool = (service: TService, app: AppConnection, method: string, credentials: unknown) =>
    service.createAppConnection(
      { name: "conn", app, method, credentials, gatewayPoolId: POOL_ID } as unknown as Parameters<
        TService["createAppConnection"]
      >[0],
      actor
    );

  test("create: ADCS Kerberos passes the Kerberos filter", async () => {
    const { service, runWithPoolFailover } = buildPoolService();

    await expect(
      createOnPool(service, AppConnection.ADCS, ADCSConnectionMethod.Kerberos, KERBEROS_CREDENTIALS)
    ).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith(
      { poolId: POOL_ID, ...ADCS_KERBEROS_GATEWAY_POOL_FILTER },
      expect.any(Function)
    );
  });

  test.each([
    [AppConnection.ADCS, ADCSConnectionMethod.UsernamePassword],
    [AppConnection.LDAP, "simple-bind"]
  ])("create: %s %s passes no filter", async (app, method) => {
    const { service, runWithPoolFailover } = buildPoolService();

    await expect(createOnPool(service, app, method, {})).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith({ poolId: POOL_ID }, expect.any(Function));
  });

  test("update: ADCS Kerberos passes the Kerberos filter", async () => {
    const { service, runWithPoolFailover } = buildPoolService({
      app: AppConnection.ADCS,
      method: ADCSConnectionMethod.Kerberos
    });

    await expect(
      service.updateAppConnection(
        AppConnection.ADCS,
        { connectionId: CONNECTION_ID, credentials: KERBEROS_CREDENTIALS } as Parameters<
          TService["updateAppConnection"]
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
    const { service, runWithPoolFailover } = buildPoolService({
      app: AppConnection.ADCS,
      method: ADCSConnectionMethod.UsernamePassword
    });

    await expect(
      service.updateAppConnection(
        AppConnection.ADCS,
        {
          connectionId: CONNECTION_ID,
          credentials: { host: "ca01.corp.example.com", username: "CORP\\svc-pki", password: "s3cret-pass" }
        } as Parameters<TService["updateAppConnection"]>[1],
        actor
      )
    ).rejects.toBe(validationReached);
    expect(runWithPoolFailover).toHaveBeenCalledWith({ poolId: POOL_ID }, expect.any(Function));
  });
});

describe("deleteAppConnection", () => {
  test("refuses to delete a connection a DigiCert CA validates domains through", async () => {
    const { service, appConnectionDAL } = buildService(
      { orgId: ACTOR_ORG_ID, projectId: null },
      {
        org: Permission.fromRules({
          rules: [{ action: OrgPermissionAppConnectionActions.Delete, subject: OrgPermissionSubjects.AppConnections }]
        })
      },
      {
        externalCertificateAuthorityDAL: {
          hasDigiCertCaLinkingDnsZoneConnection: vi.fn(async () => true)
        }
      }
    );

    await expect(service.deleteAppConnection(AppConnection.AWS, CONNECTION_ID, actor)).rejects.toThrow(BadRequestError);
    expect(appConnectionDAL.deleteById).not.toHaveBeenCalled();
  });

  test("checks for linked DigiCert DNS zones under the connection row lock and checks deferred keys before the delete returns", async () => {
    const callOrder: string[] = [];
    const hasDigiCertCaLinkingDnsZoneConnection = vi.fn(async () => {
      callOrder.push("guard");
      return false;
    });
    const { service, appConnectionDAL, connectionRowLock, connectionRowTx } = buildService(
      { orgId: ACTOR_ORG_ID, projectId: null },
      {
        org: Permission.fromRules({
          rules: [{ action: OrgPermissionAppConnectionActions.Delete, subject: OrgPermissionSubjects.AppConnections }]
        })
      },
      { externalCertificateAuthorityDAL: { hasDigiCertCaLinkingDnsZoneConnection } }
    );
    connectionRowLock.mockImplementation(() => callOrder.push("lock"));
    connectionRowTx.raw.mockImplementation(async (sql: string) => {
      callOrder.push(sql);
    });
    appConnectionDAL.deleteById.mockImplementation(async () => {
      callOrder.push("delete");
      return { id: CONNECTION_ID, app: AppConnection.AWS, encryptedCredentials: Buffer.from("{}") };
    });

    await service.deleteAppConnection(AppConnection.AWS, CONNECTION_ID, actor).catch(() => undefined);

    expect(callOrder).toEqual(["lock", "guard", "SET CONSTRAINTS ALL IMMEDIATE", "delete"]);
    expect(hasDigiCertCaLinkingDnsZoneConnection).toHaveBeenCalledWith(CONNECTION_ID, connectionRowTx);
    expect(appConnectionDAL.deleteById).toHaveBeenCalledWith(CONNECTION_ID, connectionRowTx);
  });

  test("checks DigiCert DNS zones by the stored connection ID, not the spelling in the request", async () => {
    const hasDigiCertCaLinkingDnsZoneConnection = vi.fn(async (id: string) => id === CONNECTION_ID);
    const { service, appConnectionDAL } = buildService(
      { orgId: ACTOR_ORG_ID, projectId: null },
      {
        org: Permission.fromRules({
          rules: [{ action: OrgPermissionAppConnectionActions.Delete, subject: OrgPermissionSubjects.AppConnections }]
        })
      },
      { externalCertificateAuthorityDAL: { hasDigiCertCaLinkingDnsZoneConnection } }
    );

    await expect(service.deleteAppConnection(AppConnection.AWS, CONNECTION_ID.toUpperCase(), actor)).rejects.toThrow(
      BadRequestError
    );
    expect(hasDigiCertCaLinkingDnsZoneConnection).toHaveBeenCalledWith(CONNECTION_ID, expect.anything());
    expect(appConnectionDAL.deleteById).not.toHaveBeenCalled();
  });
});

describe("a connection that authenticates as its gateway", () => {
  const canEditAndAttach = Permission.fromRules({
    rules: [
      { action: OrgPermissionAppConnectionActions.Edit, subject: OrgPermissionSubjects.AppConnections },
      { action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway }
    ]
  });

  const buildKubernetesService = () => {
    const getPlatformConnectionDetailsByGatewayId = vi.fn(async () => undefined);
    const built = buildService(
      {
        orgId: ACTOR_ORG_ID,
        projectId: null,
        app: AppConnection.Kubernetes,
        method: KubernetesConnectionMethod.GatewayServiceAccount,
        name: "prod-cluster",
        gatewayId: "gw-1",
        gatewayPoolId: null
      } as Parameters<typeof buildService>[0],
      { org: canEditAndAttach },
      {
        licenseService: new FakeLicenseService().setPlan(ACTOR_ORG_ID, { gateway: true }),
        gatewayV2DAL: { find: vi.fn(async () => [{ id: "gw-2" }]) },
        orgDAL: { findById: vi.fn(async () => ({ requireGatewayPools: false })) },
        gatewayV2Service: { getPlatformConnectionDetailsByGatewayId }
      }
    );
    return { ...built, getPlatformConnectionDetailsByGatewayId };
  };

  test("cannot be created without a gateway", async () => {
    const { service } = buildKubernetesService();

    const result = service.createAppConnection(
      {
        name: "prod-cluster",
        app: AppConnection.Kubernetes,
        method: KubernetesConnectionMethod.GatewayServiceAccount,
        credentials: {}
      } as Parameters<typeof service.createAppConnection>[0],
      actor
    );
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connections that use the Gateway Service Account method authenticate as their gateway. Set gatewayId or gatewayPoolId."
    );
  });

  test("cannot have its gateway removed", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildKubernetesService();

    const result = service.updateAppConnection(
      AppConnection.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: null },
      actor
    );
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connection 'prod-cluster' uses the Gateway Service Account method, which authenticates as its gateway"
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });

  test("validates a different gateway even when no credentials are sent", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildKubernetesService();

    // The fake gateway service knows no gateway, so reaching it is what shows validation ran.
    await expect(
      service.updateAppConnection(AppConnection.Kubernetes, { connectionId: CONNECTION_ID, gatewayId: "gw-2" }, actor)
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(getPlatformConnectionDetailsByGatewayId).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayId: "gw-2" })
    );
  });

  test("is not validated again when the gateway stays the same", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildKubernetesService();

    await service
      .updateAppConnection(AppConnection.Kubernetes, { connectionId: CONNECTION_ID, description: "prod" }, actor)
      .catch(() => undefined);
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });
});

describe("a connection whose credentials go to its gateway", () => {
  const canEditAndAttach = Permission.fromRules({
    rules: [
      { action: OrgPermissionAppConnectionActions.Edit, subject: OrgPermissionSubjects.AppConnections },
      { action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway }
    ]
  });

  const buildTokenService = () => {
    const getPlatformConnectionDetailsByGatewayId = vi.fn(async () => undefined);
    const built = buildService(
      {
        orgId: ACTOR_ORG_ID,
        projectId: null,
        app: AppConnection.Kubernetes,
        method: KubernetesConnectionMethod.ServiceAccountToken,
        name: "staging-cluster",
        gatewayId: "gw-1",
        gatewayPoolId: null
      } as Parameters<typeof buildService>[0],
      { org: canEditAndAttach },
      {
        licenseService: new FakeLicenseService().setPlan(ACTOR_ORG_ID, { gateway: true }),
        gatewayV2DAL: { find: vi.fn(async () => [{ id: "gw-2" }]) },
        orgDAL: { findById: vi.fn(async () => ({ requireGatewayPools: false })) },
        gatewayV2Service: { getPlatformConnectionDetailsByGatewayId }
      }
    );
    return { ...built, getPlatformConnectionDetailsByGatewayId };
  };

  test("needs the credentials again to move to another gateway", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildTokenService();

    const result = service.updateAppConnection(
      AppConnection.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: "gw-2" },
      actor
    );
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connection 'staging-cluster' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again"
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });

  test("does not ask for the credentials for an update that keeps the gateway", async () => {
    const { service } = buildTokenService();

    const outcome = await service
      .updateAppConnection(AppConnection.Kubernetes, { connectionId: CONNECTION_ID, description: "staging" }, actor)
      .then(
        () => null,
        (error: Error) => error
      );
    expect(outcome?.message ?? "").not.toContain("hands its credentials");
  });

  test("refuses new credentials when the gateway moved while they were being validated", async () => {
    const { service, appConnectionDAL } = buildTokenService();
    const snapshot = await appConnectionDAL.findById();
    const movedConnection = { ...snapshot, gatewayId: "gw-2" } as typeof snapshot;
    appConnectionDAL.findById.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(movedConnection);
    validationOverride.result = { url: "https://k8s.example.com:6443", token: "new-token" };

    try {
      const result = service.updateAppConnection(
        AppConnection.Kubernetes,
        { connectionId: CONNECTION_ID, credentials: { url: "https://k8s.example.com:6443", token: "new-token" } },
        actor
      );
      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow(
        "Kubernetes Connection 'staging-cluster' moved to another gateway or gateway pool while this update was being saved"
      );
    } finally {
      validationOverride.result = undefined;
    }
  });

  test("refuses an update that resends the old gateway after the connection moved", async () => {
    const { service, appConnectionDAL } = buildTokenService();
    const snapshot = await appConnectionDAL.findById();
    const movedConnection = { ...snapshot, gatewayId: "gw-2" } as typeof snapshot;
    appConnectionDAL.findById.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(movedConnection);

    const result = service.updateAppConnection(
      AppConnection.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: "gw-1", description: "staging" },
      actor
    );
    await expect(result).rejects.toThrow("moved to another gateway or gateway pool while this update was being saved");
  });

  test("keeps new credentials when the gateway stayed the same", async () => {
    const { service, appConnectionDAL, connectionRowLock } = buildTokenService();
    validationOverride.result = { url: "https://k8s.example.com:6443", token: "new-token" };

    try {
      const outcome = await service
        .updateAppConnection(
          AppConnection.Kubernetes,
          { connectionId: CONNECTION_ID, credentials: { url: "https://k8s.example.com:6443", token: "new-token" } },
          actor
        )
        .then(
          () => null,
          (error: Error) => error
        );
      expect(connectionRowLock).toHaveBeenCalledTimes(1);
      expect(appConnectionDAL.findById).toHaveBeenCalledTimes(2);
      expect(outcome?.message ?? "").not.toContain("moved to another gateway");
    } finally {
      validationOverride.result = undefined;
    }
  });

  test("cannot be created without a gateway", async () => {
    const { service } = buildTokenService();

    const result = service.createAppConnection(
      {
        name: "staging-cluster",
        app: AppConnection.Kubernetes,
        method: KubernetesConnectionMethod.ServiceAccountToken,
        credentials: { url: "https://k8s.example.com:6443", token: "service-account-token" }
      } as Parameters<typeof service.createAppConnection>[0],
      actor
    );
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it."
    );
  });

  test("refuses to remove the gateway, because the connection reaches the cluster through it", async () => {
    const { service, getPlatformConnectionDetailsByGatewayId } = buildTokenService();

    const result = service.updateAppConnection(
      AppConnection.Kubernetes,
      { connectionId: CONNECTION_ID, gatewayId: null },
      actor
    );
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Kubernetes Connection 'staging-cluster' needs a gateway to reach the service it connects to. Select another gateway or gateway pool instead of removing it."
    );
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });
});

describe("SSH, WinRM and ADCS connections hand their credentials to their gateway", () => {
  const canEditAndAttach = Permission.fromRules({
    rules: [
      { action: OrgPermissionAppConnectionActions.Edit, subject: OrgPermissionSubjects.AppConnections },
      { action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway },
      { action: OrgPermissionGatewayPoolActions.AttachGatewayPools, subject: OrgPermissionSubjects.GatewayPool }
    ]
  });

  const METHODS = [
    [AppConnection.SSH, SshConnectionMethod.Password, "SSH"],
    [AppConnection.SSH, SshConnectionMethod.SshKey, "SSH"],
    [AppConnection.WinRM, WinRMConnectionMethod.UsernamePassword, "Windows (WinRM)"],
    [AppConnection.ADCS, ADCSConnectionMethod.UsernamePassword, "Microsoft ADCS"],
    [AppConnection.ADCS, ADCSConnectionMethod.Kerberos, "Microsoft ADCS"]
  ] as const;

  const buildConnectionService = (
    app: AppConnection,
    method: string,
    scope: { projectId: string | null; abilities: Parameters<typeof buildService>[1] } = {
      projectId: null,
      abilities: { org: canEditAndAttach }
    }
  ) =>
    buildService(
      {
        orgId: ACTOR_ORG_ID,
        projectId: scope.projectId,
        app,
        method,
        name: "fleet",
        gatewayId: "gw-1",
        gatewayPoolId: null
      } as Parameters<typeof buildService>[0],
      scope.abilities,
      {
        licenseService: new FakeLicenseService().setPlan(ACTOR_ORG_ID, { gateway: true }),
        gatewayV2DAL: { find: vi.fn(async () => [{ id: "gw-2" }]) },
        orgDAL: { findById: vi.fn(async () => ({ requireGatewayPools: false })) }
      }
    );

  test.each(METHODS)("%s %s needs the credentials again to move to another gateway", async (app, method, name) => {
    const { service, appConnectionDAL } = buildConnectionService(app, method);

    const result = service.updateAppConnection(app, { connectionId: CONNECTION_ID, gatewayId: "gw-2" }, actor);
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      `${name} Connection 'fleet' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again. Send the credentials in the same request.`
    );
    expect(appConnectionDAL.transaction).not.toHaveBeenCalled();
  });

  test.each(METHODS)("%s %s needs the credentials again to move to a gateway pool", async (app, method) => {
    const { service, appConnectionDAL } = buildConnectionService(app, method);

    const result = service.updateAppConnection(app, { connectionId: CONNECTION_ID, gatewayPoolId: "pool-1" }, actor);
    await expect(result).rejects.toThrow("hands its credentials to its gateway");
    expect(appConnectionDAL.transaction).not.toHaveBeenCalled();
  });

  test("a project admin cannot move a project connection to a gateway they enrolled", async () => {
    const { service, appConnectionDAL } = buildConnectionService(AppConnection.ADCS, ADCSConnectionMethod.Kerberos, {
      projectId: "proj-1",
      abilities: {
        project: Permission.fromRules({
          rules: [{ action: ProjectPermissionAppConnectionActions.Edit, subject: ProjectPermissionSub.AppConnections }]
        }),
        org: Permission.fromRules({
          rules: [{ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway }]
        })
      }
    });

    const result = service.updateAppConnection(
      AppConnection.ADCS,
      { connectionId: CONNECTION_ID, gatewayId: "gw-2" },
      actor
    );
    await expect(result).rejects.toThrow("hands its credentials to its gateway");
    expect(appConnectionDAL.transaction).not.toHaveBeenCalled();
  });

  test.each(METHODS)("%s %s saves an update that keeps the gateway without the credentials", async (app, method) => {
    const { service, appConnectionDAL } = buildConnectionService(app, method);

    await expect(
      service.updateAppConnection(app, { connectionId: CONNECTION_ID, gatewayId: "gw-1", description: "fleet" }, actor)
    ).resolves.toMatchObject({ gatewayId: "gw-1", description: "fleet" });
    expect(appConnectionDAL.updateById).toHaveBeenCalledWith(
      CONNECTION_ID,
      expect.objectContaining({ gatewayId: "gw-1", description: "fleet", encryptedCredentials: undefined }),
      expect.anything()
    );
  });

  test.each(METHODS)("%s %s removes the gateway without the credentials", async (app, method) => {
    const { service, appConnectionDAL } = buildConnectionService(app, method);

    await expect(
      service.updateAppConnection(app, { connectionId: CONNECTION_ID, gatewayId: null }, actor)
    ).resolves.toMatchObject({ gatewayId: null });
    expect(appConnectionDAL.updateById).toHaveBeenCalledWith(
      CONNECTION_ID,
      expect.objectContaining({ gatewayId: null, encryptedCredentials: undefined }),
      expect.anything()
    );
  });

  test("moves when the credentials come with the request, validating them through the new gateway", async () => {
    const { service } = buildConnectionService(AppConnection.SSH, SshConnectionMethod.Password);
    const sentCred = "sent-with-the-move";
    const credentials = { host: "10.0.0.5", port: 22, username: "scanner", password: sentCred };
    validationOverride.result = credentials;
    validationOverride.gatewayIds = [];

    try {
      await expect(
        service.updateAppConnection(
          AppConnection.SSH,
          { connectionId: CONNECTION_ID, gatewayId: "gw-2", credentials } as Parameters<
            typeof service.updateAppConnection
          >[1],
          actor
        )
      ).resolves.toMatchObject({ gatewayId: "gw-2", gatewayPoolId: null, credentials });
      expect(validationOverride.gatewayIds).toEqual(["gw-2"]);
    } finally {
      validationOverride.result = undefined;
    }
  });
});
