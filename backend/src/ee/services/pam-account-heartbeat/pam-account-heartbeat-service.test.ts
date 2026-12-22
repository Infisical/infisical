import { beforeAll, describe, expect, test, vi } from "vitest";

import {
  PamResourcePermissionActions,
  PamResourcePermissionSub,
  TAccountAccessInput
} from "@app/domains/pam/pam/ce/module";
import { FakePamPermissionService } from "@app/domains/pam/pam/ce/testing/fake-pam-permission-service";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { NotFoundError } from "@app/lib/errors";

import { PAM_ROTATION_FACTORY_MAP, TPamRotationHandler } from "../pam-account-rotation/pam-rotation-handlers";
import { PamAccountType, PamHeartbeatStatus, PamSshAuthMethod } from "../pam/pam-enums";
import { pamAccountHeartbeatServiceFactory } from "./pam-account-heartbeat-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const gatewayTestConnection = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const gatewayBuiltTestConnection = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock("@app/ee/services/pam/pam-gateway-fns", () => ({
  testConnectionWithGateway: (...args: unknown[]) => gatewayTestConnection(...args),
  testBuiltConnectionWithGateway: (...args: unknown[]) => gatewayBuiltTestConnection(...args)
}));

const builtTest = (call = 0) =>
  gatewayBuiltTestConnection.mock.calls[call][0] as {
    host: string;
    port: number;
    request: Record<string, unknown>;
    additionalPorts?: number[];
  };

const blobOf = (data: Record<string, unknown>) => Buffer.from(JSON.stringify(data));

const buildWindowsAccount = (overrides: Record<string, unknown> = {}) => ({
  id: "acc-win",
  projectId: "proj-1",
  folderId: null,
  accountType: PamAccountType.Windows,
  credentialConfigured: true,
  rotationAccountId: null,
  encryptedCredentials: blobOf({ username: "svc_app", password: "pw" }),
  encryptedConnectionDetails: blobOf({ host: "win.corp.local", port: 5985 }),
  encryptedInternalMetadata: null,
  templateSettings: { heartbeat: { enabled: true, intervalSeconds: 3600 } },
  templateName: "Windows Prod",
  templateGatewayId: "gw-1",
  templateGatewayPoolId: null,
  gatewayId: null,
  gatewayPoolId: null,
  ...overrides
});

const buildService = (
  account: Record<string, unknown>,
  opts: { testCredential?: TPamRotationHandler["testCredential"]; rotator?: Record<string, unknown> } = {}
) => {
  const updateById = vi.fn(async () => undefined);
  const testCredential = opts.testCredential ?? vi.fn(async () => true);
  const assertGatewayBindingInOrg = vi.fn<(input: unknown) => Promise<void>>(async () => undefined);
  const handler = { validateTarget: vi.fn(), applyPasswordChange: vi.fn(), testCredential } as TPamRotationHandler;
  const rotationHandlers = {
    [PamAccountType.Postgres]: handler,
    [PamAccountType.MySQL]: handler,
    [PamAccountType.MsSQL]: handler,
    [PamAccountType.OracleDB]: handler,
    [PamAccountType.Windows]: handler,
    [PamAccountType.WindowsAd]: handler
  } as typeof PAM_ROTATION_FACTORY_MAP;

  const identityCipher = {
    encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
    decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
  };

  const deps = {
    pamAccountDAL: {
      findByIdWithDetails: vi.fn(async (id: string) =>
        opts.rotator && id === opts.rotator.id ? opts.rotator : account
      ),
      updateById
    },
    gatewayConnectionService: { getPlatformConnectionDetailsByGatewayId: vi.fn() },
    gatewayRoutingService: { resolveEffectiveGatewayId: vi.fn(async () => "gw-1") },
    gatewayAttachService: { assertGatewayBindingInOrg },
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn(async () => identityCipher) },
    pamPermissionService: {
      getPamPermission: vi.fn(),
      assertAccountAccess(input: TAccountAccessInput) {
        return FakePamPermissionService.prototype.assertAccountAccess.call(this, input);
      }
    },
    projectDAL: { findById: vi.fn(async () => ({ id: "proj-1", orgId: "org-1" })) },
    rotationHandlers
  };

  const service = pamAccountHeartbeatServiceFactory(
    deps as unknown as Parameters<typeof pamAccountHeartbeatServiceFactory>[0]
  );
  return {
    service,
    updateById,
    testCredential,
    assertGatewayBindingInOrg,
    pamPermissionService: deps.pamPermissionService
  };
};

describe("heartbeat: Windows", () => {
  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  test("a Windows account is checked over WinRM, not by a reachability probe", async () => {
    const { service, testCredential, updateById } = buildService(buildWindowsAccount());

    const result = await service.checkScheduledAccount("acc-win");

    expect(testCredential).toHaveBeenCalledTimes(1);
    expect(gatewayBuiltTestConnection).not.toHaveBeenCalled();
    expect(result?.status).toBe(PamHeartbeatStatus.Healthy);
    expect(updateById).toHaveBeenCalledWith(
      "acc-win",
      expect.objectContaining({ heartbeatStatus: PamHeartbeatStatus.Healthy })
    );
  });

  test("a rejected credential stops the schedule instead of retrying into a lockout", async () => {
    const { service, updateById } = buildService(buildWindowsAccount(), {
      testCredential: vi.fn(async () => false)
    });

    const result = await service.checkScheduledAccount("acc-win");

    expect(result?.status).toBe(PamHeartbeatStatus.InvalidCredentials);
    expect(updateById).toHaveBeenCalledWith("acc-win", expect.objectContaining({ nextHeartbeatAt: null }));
  });

  test("a transport failure is never reported as a wrong password", async () => {
    const { service, updateById } = buildService(buildWindowsAccount(), {
      testCredential: vi.fn(async () => {
        throw new Error("dial tcp: i/o timeout");
      })
    });

    const result = await service.checkScheduledAccount("acc-win");

    expect(result?.status).toBe(PamHeartbeatStatus.CannotCheck);
    // Still scheduled: nothing here incremented a bad-password counter.
    expect(updateById).toHaveBeenCalledWith(
      "acc-win",
      expect.objectContaining({ heartbeatStatus: PamHeartbeatStatus.CannotCheck })
    );
    const [, update] = updateById.mock.calls[0] as unknown as [string, { nextHeartbeatAt: Date | null }];
    expect(update.nextHeartbeatAt).not.toBeNull();
  });

  test("a delegated local account validates through its rotator", async () => {
    const rotator = {
      id: "acc-rotator",
      projectId: "proj-1",
      encryptedCredentials: blobOf({ username: "admin", password: "admin-pw" })
    };
    const { service, testCredential } = buildService(buildWindowsAccount({ rotationAccountId: "acc-rotator" }), {
      rotator
    });

    await service.checkScheduledAccount("acc-win");

    expect(testCredential).toHaveBeenCalledWith(
      expect.objectContaining({ verifyVia: { username: "admin", password: "admin-pw" } }),
      expect.anything()
    );
  });

  test("Windows AD binds as itself rather than through a rotator", async () => {
    const { service, testCredential } = buildService(
      buildWindowsAccount({
        id: "acc-ad",
        accountType: PamAccountType.WindowsAd,
        rotationAccountId: "acc-rotator",
        encryptedConnectionDetails: blobOf({
          domain: "corp.local",
          dcAddress: "dc1.corp.local",
          hosts: "win1.corp.local",
          port: 389,
          rdpPort: 3389,
          useLdaps: false,
          ldapRejectUnauthorized: true
        })
      })
    );

    await service.checkScheduledAccount("acc-ad");

    expect(testCredential).toHaveBeenCalledWith(expect.objectContaining({ verifyVia: undefined }), expect.anything());
  });

  test("an account with no stored password is unknown, not failing", async () => {
    const { service } = buildService(buildWindowsAccount({ encryptedCredentials: blobOf({ username: "svc_app" }) }));

    const result = await service.checkScheduledAccount("acc-win");

    expect(result?.status).toBe(PamHeartbeatStatus.Unknown);
  });
});

describe("heartbeat: SSH certificate", () => {
  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  test("mints a short-lived certificate and logs in with it", async () => {
    gatewayBuiltTestConnection.mockReset();
    gatewayBuiltTestConnection.mockResolvedValue({ ok: true });

    const { SshCertKeyAlgorithm, createSshKeyPair } = await import("@app/lib/ssh");
    const { publicKey, privateKey } = await createSshKeyPair(SshCertKeyAlgorithm.ED25519);

    const account = {
      id: "acc-ssh",
      projectId: "proj-1",
      folderId: null,
      accountType: PamAccountType.SSH,
      credentialConfigured: true,
      rotationAccountId: null,
      encryptedCredentials: blobOf({ authMethod: PamSshAuthMethod.Certificate, username: "ubuntu" }),
      encryptedConnectionDetails: blobOf({ host: "10.0.0.5", port: 22 }),
      encryptedInternalMetadata: blobOf({
        caPrivateKey: privateKey,
        caPublicKey: publicKey,
        caKeyAlgorithm: "ED25519"
      }),
      templateSettings: { heartbeat: { enabled: true, intervalSeconds: 3600 } },
      templateName: "SSH Prod",
      templateGatewayId: "gw-1",
      templateGatewayPoolId: null,
      gatewayId: null,
      gatewayPoolId: null
    };

    const { service } = buildService(account);
    const result = await service.checkScheduledAccount("acc-ssh");

    expect(result?.status).toBe(PamHeartbeatStatus.Healthy);
    const { request } = builtTest();
    expect(request).toMatchObject({ mode: "ssh", authMethod: PamSshAuthMethod.Certificate, username: "ubuntu" });
    expect((request as { certificate?: string }).certificate).toBeTruthy();
  });
});

describe("heartbeat: manual check permissions", () => {
  const actor = {
    principal: { type: ActorType.USER, id: "user-1" },
    org: { id: "org-1" }
  } as unknown as Parameters<ReturnType<typeof pamAccountHeartbeatServiceFactory>["checkAccount"]>[1];

  const permissionFor = (actions: PamResourcePermissionActions[]) =>
    Permission.fromRules({
      rules: actions.map((action) => ({ action, subject: PamResourcePermissionSub.PamResource }))
    }) as never;

  // A manual check sends the stored credential to whatever target the account currently points at, so it is
  // gated on reading the credential rather than on editing the account.
  test("an actor with ViewCredentials may run one", async () => {
    const { service, pamPermissionService, testCredential } = buildService(buildWindowsAccount({ folderId: null }));
    pamPermissionService.getPamPermission.mockResolvedValue(
      permissionFor([PamResourcePermissionActions.ViewCredentials])
    );

    await service.checkAccount({ accountId: "acc-win", projectId: "proj-1" }, actor);

    expect(testCredential).toHaveBeenCalled();
  });

  test("EditAccounts alone is refused before the target is contacted", async () => {
    const { service, pamPermissionService, testCredential } = buildService(buildWindowsAccount({ folderId: null }));
    pamPermissionService.getPamPermission.mockResolvedValue(
      permissionFor([PamResourcePermissionActions.EditAccounts, PamResourcePermissionActions.ReadAccounts])
    );

    await expect(service.checkAccount({ accountId: "acc-win", projectId: "proj-1" }, actor)).rejects.toThrow();
    expect(testCredential).not.toHaveBeenCalled();
  });
});

describe("heartbeat: gateway binding check", () => {
  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  test.each([
    [
      "the account's own gateway",
      { gatewayId: "gw-own", templateGatewayId: null },
      { gatewayId: "gw-own", gatewayPoolId: null }
    ],
    [
      "the account's own pool",
      { gatewayPoolId: "pool-own", templateGatewayId: null },
      { gatewayId: null, gatewayPoolId: "pool-own" }
    ],
    [
      "a binding inherited from the template",
      { templateGatewayId: "gw-template", templateGatewayPoolId: "pool-template" },
      { gatewayId: "gw-template", gatewayPoolId: "pool-template" }
    ]
  ])("checks %s against the project's org", async (_label, overrides, binding) => {
    const { service, assertGatewayBindingInOrg } = buildService(buildWindowsAccount(overrides));

    await service.checkScheduledAccount("acc-win");

    expect(assertGatewayBindingInOrg).toHaveBeenCalledWith({ ...binding, orgId: "org-1" });
  });

  test.each([
    ["Windows", buildWindowsAccount()],
    [
      "Postgres",
      buildWindowsAccount({
        id: "acc-pg",
        accountType: PamAccountType.Postgres,
        encryptedCredentials: blobOf({ username: "app", password: "pw" }),
        encryptedConnectionDetails: blobOf({
          host: "db.internal",
          port: 5432,
          database: "app",
          sslEnabled: false,
          sslRejectUnauthorized: false
        })
      })
    ]
  ])("a %s account whose binding fails the check is never probed", async (_label, account) => {
    gatewayBuiltTestConnection.mockReset();
    const { service, testCredential, assertGatewayBindingInOrg } = buildService(account);
    assertGatewayBindingInOrg.mockRejectedValueOnce(new NotFoundError({ message: "Gateway with ID 'gw-1' not found" }));

    const result = await service.checkScheduledAccount(account.id);

    expect(result).toMatchObject({
      status: PamHeartbeatStatus.CannotCheck,
      message: "Gateway with ID 'gw-1' not found"
    });
    expect(testCredential).not.toHaveBeenCalled();
    expect(gatewayBuiltTestConnection).not.toHaveBeenCalled();
  });
});
