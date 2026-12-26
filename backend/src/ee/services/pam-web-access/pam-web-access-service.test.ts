import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, test, vi } from "vitest";
import type WebSocket from "ws";

import { GatewayProxyProtocol } from "@app/domains/platform/gateway/ce/module";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";

import { PamAccountType, PamPostgresAuthMethod } from "../pam/pam-enums";
import { handleGatewayWebAccessSession } from "./pam-gateway-session-handler";
import { pamWebAccessServiceFactory } from "./pam-web-access-service";
import { handlePostgresSession } from "./postgres/pam-postgres-session-handler";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("./pam-gateway-session-handler", () => ({
  handleGatewayWebAccessSession: vi.fn(async () => ({ cleanup: async () => undefined }))
}));

vi.mock("./postgres/pam-postgres-session-handler", () => ({
  handlePostgresSession: vi.fn(async () => ({ cleanup: async () => undefined })),
  handleCockroachdbSession: vi.fn()
}));

const WITH_WORKER = "gateway-with-worker";
const WITHOUT_WORKER = "gateway-without-worker";

const GATEWAYS: Record<string, { id: string; capabilities: Record<string, unknown> }> = {
  [WITH_WORKER]: { id: WITH_WORKER, capabilities: { pamWebAccess: true } },
  [WITHOUT_WORKER]: { id: WITHOUT_WORKER, capabilities: {} }
};

const CONNECTION_DETAILS = {
  host: "orders.db.internal",
  port: 5432,
  database: "orders",
  sslEnabled: false,
  sslRejectUnauthorized: true
};
const CREDENTIALS = { authMethod: PamPostgresAuthMethod.Password, username: "app", password: "app-password" };

const ENCRYPTED_CONNECTION_DETAILS = "encrypted connection details";
const ENCRYPTED_CREDENTIALS = "encrypted credentials";

const account = {
  id: "account-1",
  projectId: "project-1",
  name: "orders-db",
  accountType: PamAccountType.Postgres,
  folderId: null,
  folderName: null,
  gatewayId: null,
  gatewayPoolId: "pool-1",
  templateGatewayId: null,
  templateGatewayPoolId: null,
  recordingConnectionId: null,
  templateRecordingConnectionId: null,
  settingsOverrides: null,
  templateSettings: {},
  templatePolicies: {},
  credentialConfigured: true,
  encryptedConnectionDetails: Buffer.from(ENCRYPTED_CONNECTION_DETAILS),
  encryptedCredentials: Buffer.from(ENCRYPTED_CREDENTIALS)
};

const buildService = ({ pool, unreachable = [] }: { pool: string[]; unreachable?: string[] }) => {
  const decrypted: string[] = [];
  const plaintexts: Record<string, unknown> = {
    [ENCRYPTED_CONNECTION_DETAILS]: CONNECTION_DETAILS,
    [ENCRYPTED_CREDENTIALS]: CREDENTIALS
  };

  const openProxy = vi.fn(async ({ gatewayId }: { gatewayId: string; protocol: GatewayProxyProtocol }) => {
    if (unreachable.includes(gatewayId)) throw new Error(`Gateway ${gatewayId} is unreachable`);
    return { port: 4000, cleanup: async () => undefined };
  });

  const pamSessionDAL = {
    endExpiredWebSessions: vi.fn(async () => undefined),
    countActiveWebSessions: vi.fn(async () => 0),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    create: vi.fn(async () => ({ id: "session-1", accountId: account.id })),
    updateById: vi.fn(async () => undefined),
    activateSession: vi.fn(async () => undefined),
    endSessionById: vi.fn(async () => null),
    isSessionTerminated: vi.fn(async () => false)
  };

  // Tries the pool's gateways in order, moving on when a tunnel fails, as the routing service does
  const runWithPoolFailover = async <T>(_input: unknown, operation: (gatewayId: string) => Promise<T>) => {
    const tryFrom = async (index: number): Promise<{ result: T; gatewayId: string }> => {
      try {
        return { result: await operation(pool[index]), gatewayId: pool[index] };
      } catch (err) {
        if (index + 1 >= pool.length) throw err;
        return tryFrom(index + 1);
      }
    };
    return tryFrom(0);
  };

  const deps = {
    pamAccountDAL: { findByIdWithDetails: vi.fn(async () => account) },
    pamAccessRequestService: { checkGrant: vi.fn() },
    pamDevicePostureService: { enforce: vi.fn(), findActiveGrant: vi.fn() },
    pamPermissionService: { getLaunchAccessRemainingMs: vi.fn(async () => null) },
    auditLogService: { createAuditLog: vi.fn(async () => undefined) },
    oneTimeTokenService: { issue: vi.fn() },
    pamSessionDAL,
    membershipDAL: { lockOrgMembershipForUser: vi.fn(async () => ({ isActive: true })) },
    orgDAL: { findById: vi.fn(async () => ({ id: "org-1", rootOrgId: null })) },
    gatewayConnectionService: {
      getPAMConnectionDetails: vi.fn(async ({ gatewayId }: { gatewayId: string }) => ({ gatewayId })),
      openProxy,
      withProxy: vi.fn(async () => undefined)
    },
    gatewayReadService: {
      findGatewayById: vi.fn(async ({ gatewayId }: { gatewayId: string }) => GATEWAYS[gatewayId])
    },
    gatewayRoutingService: { resolveEffectiveGatewayId: vi.fn(async () => pool[0]), runWithPoolFailover },
    gatewayAttachService: { assertGatewayBindingInOrg: vi.fn(async () => undefined) },
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn(async () => ({
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => {
          decrypted.push(cipherTextBlob.toString());
          return Buffer.from(JSON.stringify(plaintexts[cipherTextBlob.toString()]));
        }
      }))
    },
    userDAL: { findById: vi.fn(async () => ({ email: "ada@example.com" })) },
    eventBusService: { subscribe: vi.fn() },
    aiService: { getOrgAiModel: vi.fn(async () => null) }
  };

  const service = pamWebAccessServiceFactory(deps as unknown as Parameters<typeof pamWebAccessServiceFactory>[0]);
  return { service, decrypted, openProxy, pamSessionDAL };
};

const connect = async (service: ReturnType<typeof buildService>["service"]) => {
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    ping: vi.fn(),
    terminate: vi.fn()
  });
  await service.handleWebSocketConnection({
    socket: socket as unknown as WebSocket,
    accountId: account.id,
    projectId: account.projectId,
    orgId: "org-1",
    accountName: account.name,
    auditLogInfo: {} as AuditLogInfo,
    userId: "user-1",
    actorEmail: "ada@example.com",
    actorName: "Ada",
    actorIp: "127.0.0.1",
    actorUserAgent: "vitest",
    reason: null,
    preAuthMessages: [],
    preAuthHandler: () => undefined
  });
  // Ends the session so its timers don't outlive the test
  socket.emit("close");
};

const protocolsTried = (openProxy: ReturnType<typeof buildService>["openProxy"]) =>
  openProxy.mock.calls.map(([{ protocol }]) => protocol);

describe("pamWebAccessService.handleWebSocketConnection choosing where a session runs", () => {
  beforeEach(() => {
    vi.mocked(handleGatewayWebAccessSession).mockClear();
    vi.mocked(handlePostgresSession).mockClear();
  });

  test("runs it on a gateway with a worker without decrypting the credentials", async () => {
    const { service, decrypted, openProxy, pamSessionDAL } = buildService({ pool: [WITH_WORKER] });

    await connect(service);

    expect(pamSessionDAL.activateSession).toHaveBeenCalledOnce();
    expect(protocolsTried(openProxy)).toEqual([GatewayProxyProtocol.PamWebAccess]);
    expect(handleGatewayWebAccessSession).toHaveBeenCalledWith(expect.anything(), {
      accountType: PamAccountType.Postgres,
      dialectName: "Postgres"
    });
    expect(handlePostgresSession).not.toHaveBeenCalled();
    expect(decrypted).toEqual([ENCRYPTED_CONNECTION_DETAILS]);
  });

  test("runs it with the platform's driver and the credentials on a gateway without a worker", async () => {
    const { service, decrypted, openProxy, pamSessionDAL } = buildService({ pool: [WITHOUT_WORKER] });

    await connect(service);

    expect(pamSessionDAL.activateSession).toHaveBeenCalledOnce();
    expect(protocolsTried(openProxy)).toEqual([GatewayProxyProtocol.Pam]);
    expect(handlePostgresSession).toHaveBeenCalledWith(expect.anything(), {
      connectionDetails: CONNECTION_DETAILS,
      credentials: CREDENTIALS
    });
    expect(handleGatewayWebAccessSession).not.toHaveBeenCalled();
    expect(decrypted).toEqual([ENCRYPTED_CONNECTION_DETAILS, ENCRYPTED_CREDENTIALS]);
  });

  test("chooses again for the next gateway when one with a worker is unreachable", async () => {
    const { service, decrypted, openProxy, pamSessionDAL } = buildService({
      pool: [WITH_WORKER, WITHOUT_WORKER],
      unreachable: [WITH_WORKER]
    });

    await connect(service);

    expect(protocolsTried(openProxy)).toEqual([GatewayProxyProtocol.PamWebAccess, GatewayProxyProtocol.Pam]);
    expect(pamSessionDAL.updateById).toHaveBeenCalledWith("session-1", { gatewayId: WITHOUT_WORKER });
    expect(handlePostgresSession).toHaveBeenCalledOnce();
    expect(handleGatewayWebAccessSession).not.toHaveBeenCalled();
    expect(decrypted).toEqual([ENCRYPTED_CONNECTION_DETAILS, ENCRYPTED_CREDENTIALS]);
  });

  test("chooses again for the next gateway when one without a worker is unreachable", async () => {
    const { service, decrypted, openProxy, pamSessionDAL } = buildService({
      pool: [WITHOUT_WORKER, WITH_WORKER],
      unreachable: [WITHOUT_WORKER]
    });

    await connect(service);

    expect(protocolsTried(openProxy)).toEqual([GatewayProxyProtocol.Pam, GatewayProxyProtocol.PamWebAccess]);
    expect(pamSessionDAL.updateById).toHaveBeenCalledWith("session-1", { gatewayId: WITH_WORKER });
    expect(handleGatewayWebAccessSession).toHaveBeenCalledOnce();
    expect(handlePostgresSession).not.toHaveBeenCalled();
    expect(decrypted).toEqual([ENCRYPTED_CONNECTION_DETAILS]);
  });
});
