import { describe, expect, it, vi } from "vitest";

import { TableName, TAgentVaultServices } from "@app/db/schemas";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { EventResultStatus } from "@app/domains/platform/events/ce/module";

import { AgentVaultCredentialType } from "../agent-vault/agent-vault-enums";
import { agentVaultGitHubDALFactory } from "./agent-vault-github-dal";
import { agentVaultGitHubServiceFactory } from "./agent-vault-github-service";

const provider = vi.hoisted(() => ({
  issueToken: vi.fn<(scope: unknown, retain: (token: string, expiresAt: Date) => Promise<void>) => Promise<Date>>(),
  resolveScope: vi.fn(),
  revokeToken: vi.fn<(token: string) => Promise<void>>()
}));

vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  getGitHubDelegationInstallation: async () => provider,
  revokeGitHubDelegationToken: provider.revokeToken
}));

const ID = "4506c7c8-a87a-4994-a53d-b6231ee970ff";

const buildService = () => {
  vi.resetAllMocks();
  const session = {
    id: ID,
    projectId: ID,
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null as Date | null,
    githubDelegation: {
      grantId: ID,
      bundleId: ID,
      issuedAt: new Date().toISOString(),
      credential: {
        type: "github-app",
        maxSessionSeconds: 900,
        connectionId: ID,
        repositories: { type: "selected", ids: [1] },
        permissions: { contents: "write" }
      },
      scope: {
        accountId: 1,
        repositories: [{ id: 1, fullName: "example/repo" }],
        permissions: { contents: "write", metadata: "read" }
      },
      services: [
        { id: ID, host: "api.github.com", httpPolicy: { allowedMethods: ["GET"], allowedPathPrefixes: ["/repos"] } }
      ]
    }
  };
  provider.resolveScope.mockResolvedValue(session.githubDelegation.scope);
  const lease = {
    encryptedToken: null as Buffer | null,
    providerExpiresAt: new Date(Date.now() + 120_000),
    orgId: ID,
    verified: false
  };
  const leaseInsert = vi.fn(async (data: Partial<typeof lease>) => Object.assign(lease, data));
  const failVerificationCommit = vi.fn();
  const grant = vi.fn().mockResolvedValue({ id: ID });
  const connection = (table: TableName, inTransaction: boolean) => {
    const row = table === TableName.AgentVaultSession ? session : lease;
    return {
      where: vi.fn().mockReturnThis(),
      whereRaw: vi.fn().mockReturnThis(),
      whereNull: vi.fn().mockReturnThis(),
      whereIn: vi.fn().mockReturnThis(),
      forUpdate: vi.fn().mockReturnThis(),
      first: table === TableName.Membership ? grant : async () => row,
      insert: async (data: Partial<typeof lease>) => {
        expect(inTransaction).toBe(false);
        await leaseInsert(data);
      },
      update: (data: Partial<typeof lease> | { revokedAt: Date }, returning?: string) => {
        const apply = async () => {
          if ("verified" in data) failVerificationCommit();
          Object.assign(row, data);
          return [{ id: ID }];
        };
        return returning || table !== TableName.AgentVaultSession ? apply() : { returning: apply };
      }
    };
  };
  const tx = (table: TableName) => connection(table, true);
  const db = Object.assign((table: TableName) => connection(table, false), {
    transaction: (action: (trx: typeof tx) => Promise<unknown>) => action(tx)
  });
  const emit = vi.fn().mockResolvedValue(undefined);
  const queue = vi.fn().mockResolvedValue(undefined);
  provider.issueToken.mockImplementation(async (_, retain) => {
    await retain("fixture-token", lease.providerExpiresAt);
    return lease.providerExpiresAt;
  });
  provider.revokeToken.mockResolvedValue(undefined);
  const app = { app: AppConnectionProvider.GitHub, orgId: ID, projectId: ID };
  const connectionAccessService = {
    findById: vi.fn().mockResolvedValue(app),
    reveal: vi.fn().mockResolvedValue(app),
    connectForProject: vi.fn().mockResolvedValue(app)
  };
  const service = agentVaultGitHubServiceFactory({
    connectionAccessService,
    agentVaultGitHubDAL: agentVaultGitHubDALFactory(db as never),
    eventEmitter: { emit },
    queueService: { queue },
    kmsDataKeyService: {
      createCipherPairWithDataKey: async () => ({
        encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      })
    }
  } as unknown as Parameters<typeof agentVaultGitHubServiceFactory>[0]);
  const githubService = (maxSessionSeconds = 900) =>
    ({
      id: ID,
      hostPattern: "api.github.com",
      credentialType: AgentVaultCredentialType.GitHubApp,
      credentialConfig: { ...session.githubDelegation.credential, maxSessionSeconds },
      ...session.githubDelegation.services[0].httpPolicy
    }) as TAgentVaultServices;
  const prepare = (services: TAgentVaultServices[]) =>
    service.prepareSession({
      services,
      bundleId: ID,
      orgId: ID,
      projectId: ID,
      actor: { userId: ID, identityId: null },
      requestedMs: 45 * 60_000,
      tx: tx as never
    });
  return {
    service,
    session,
    lease,
    queue,
    failVerificationCommit,
    leaseInsert,
    emit,
    tx,
    connectionAccessService,
    grant,
    githubService,
    prepare
  };
};

describe("Agent Vault GitHub sessions", () => {
  it("uses the strictest limit in a bundle without calling GitHub while grants are locked", async () => {
    const { prepare, githubService } = buildService();
    const result = await prepare([
      githubService(900),
      { ...githubService(300), id: "uploads", hostPattern: "uploads.github.com" }
    ]);

    expect(result?.expiresAt.getTime()).toBe(Date.parse(result!.githubDelegation.issuedAt) + 300_000);
    expect(provider.resolveScope).not.toHaveBeenCalled();
    expect(provider.issueToken).not.toHaveBeenCalled();
  });

  it("requires a direct bundle grant for the session owner", async () => {
    const { grant, prepare, githubService } = buildService();
    grant.mockResolvedValue(undefined);
    await expect(prepare([githubService()])).rejects.toThrow(/direct GitHub access bundle grant/);
    expect(provider.issueToken).not.toHaveBeenCalled();
  });

  it("rejects different repository profiles in one session", async () => {
    const { prepare, githubService, session } = buildService();
    const other = {
      ...githubService(),
      hostPattern: "uploads.github.com",
      credentialConfig: { ...session.githubDelegation.credential, repositories: { type: "selected", ids: [2] } }
    };
    await expect(prepare([githubService(), other])).rejects.toThrow(/one connection and permission profile/);
    expect(provider.issueToken).not.toHaveBeenCalled();
  });

  it("refuses a connection outside the project before revealing it", async () => {
    const { service, session, connectionAccessService } = buildService();
    connectionAccessService.findById.mockResolvedValue({
      app: AppConnectionProvider.GitHub,
      orgId: ID,
      projectId: "another-project"
    });
    await expect(service.issueSessionCredential(session as never, ID)).rejects.toThrow(/unavailable in this project/);
    expect(connectionAccessService.reveal).not.toHaveBeenCalled();
    expect(provider.issueToken).not.toHaveBeenCalled();
  });

  it("shortens a one-hour session and its cleanup job to the installation token expiry", async () => {
    const { service, session, lease, queue } = buildService();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      session.githubDelegation.credential.maxSessionSeconds = 3600;
      session.expiresAt = new Date(Date.now() + 60 * 60_000);
      lease.providerExpiresAt = new Date(Date.now() + 59 * 60_000);

      const deadline = await service.issueSessionCredential({ ...session } as never, ID);

      expect(deadline).toEqual(lease.providerExpiresAt);
      expect(session.expiresAt).toEqual(lease.providerExpiresAt);
      expect(lease.verified).toBe(true);
      expect(queue).toHaveBeenCalledTimes(2);
      const deduplication = { id: `${ID}-expiry`, replace: true };
      expect(queue.mock.calls[0][3]).toMatchObject({ delay: 60 * 60_000, deduplication });
      expect(queue.mock.calls[1][3]).toMatchObject({ delay: 59 * 60_000, deduplication });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a shorter session when the token lasts longer", async () => {
    const { service, session, queue } = buildService();
    const requested = session.expiresAt;
    expect(await service.issueSessionCredential({ ...session } as never, ID)).toEqual(requested);
    expect(session.expiresAt).toEqual(requested);
    expect(queue).toHaveBeenCalledOnce();
  });

  it("reuses the verified credential after expansion, then revokes it when the repository is removed", async () => {
    const { service, session, githubService, lease } = buildService();
    await service.issueSessionCredential(session as never, ID);
    const row = (ids: number[]) => ({
      ...githubService(),
      allowedMethods: null,
      credentialConfig: { ...session.githubDelegation.credential, repositories: { type: "selected", ids } }
    });
    const first = await service.readSessionCredential(session as never, [row([1])]);
    const expanded = await service.readSessionCredential(session as never, [row([1, 2])]);

    expect(lease.verified).toBe(true);
    expect(expanded?.token).toEqual("fixture-token");
    expect(first).toEqual(expanded);
    expect(expanded?.servicePolicies.get(ID)?.allowedMethods).toEqual(["GET"]);
    expect(provider.issueToken).toHaveBeenCalledOnce();
    await expect(service.readSessionCredential(session as never, [row([2])])).rejects.toThrow(/revoked/);
    expect(lease.encryptedToken).toBeNull();
    expect(session.revokedAt).toBeInstanceOf(Date);
    expect(provider.revokeToken).toHaveBeenCalledWith("fixture-token");
  });

  it("retires a running session whose deadline exceeds a reduced service limit", async () => {
    const { service, session, githubService } = buildService();
    session.expiresAt = new Date(Date.now() + 90_000);
    await service.issueSessionCredential(session as never, ID);
    await expect(service.readSessionCredential(session as never, [githubService(60)])).rejects.toThrow(/revoked/);
    expect(provider.revokeToken).toHaveBeenCalledWith("fixture-token");
  });
});

describe("Agent Vault GitHub revocation durability", () => {
  it("requires an expiry job before issuing a provider credential", async () => {
    const { service, queue, session } = buildService();
    queue.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(service.issueSessionCredential(session as never, ID)).rejects.toThrow("queue unavailable");
    expect(provider.issueToken).not.toHaveBeenCalled();
  });

  it("revokes the token if the cleanup job cannot move to the earlier deadline", async () => {
    const { service, session, queue, lease } = buildService();
    lease.providerExpiresAt = new Date(Date.now() + 30_000);
    queue.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("queue unavailable"));

    await expect(service.issueSessionCredential({ ...session } as never, ID)).rejects.toThrow("queue unavailable");
    expect(session.revokedAt).toBeInstanceOf(Date);
    expect(lease.encryptedToken).toBeNull();
    expect(provider.revokeToken).toHaveBeenCalledWith("fixture-token");
  });

  it("can revoke the retained credential when final database verification fails", async () => {
    const { service, session, lease, failVerificationCommit, leaseInsert, emit, tx } = buildService();
    failVerificationCommit.mockImplementationOnce(() => {
      throw new Error("verification transaction failed");
    });

    await expect(service.issueSessionCredential(session as never, ID)).rejects.toMatchObject({
      error: new Error("verification transaction failed")
    });

    expect(leaseInsert.mock.calls[0]?.[0].encryptedToken).toBeInstanceOf(Buffer);
    expect(lease.verified).toBe(false);
    expect(lease.encryptedToken).toBeNull();
    expect(session.revokedAt).toBeInstanceOf(Date);
    expect(emit).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "agent-vault.github-token.revoked", data: { sessionId: ID } })],
      tx
    );
    expect(provider.revokeToken).toHaveBeenCalledWith("fixture-token");
  });

  it("keeps an in-flight provider credential unusable when the session is revoked before issuance finishes", async () => {
    const { service, session, lease, leaseInsert } = buildService();
    provider.issueToken.mockImplementationOnce(async (_, retain) => {
      session.revokedAt = new Date();
      await retain("fixture-token", lease.providerExpiresAt);
      return lease.providerExpiresAt;
    });

    await expect(service.issueSessionCredential(session as never, ID)).rejects.toThrow("session is no longer active");
    expect(leaseInsert).toHaveBeenCalledOnce();
    expect(lease.verified).toBe(false);
    expect(lease.encryptedToken).toBeNull();
    expect(provider.revokeToken).toHaveBeenCalledWith("fixture-token");
  });

  it("keeps revocation material available when the upstream revocation has to be retried", async () => {
    const { service, session, lease } = buildService();
    lease.encryptedToken = Buffer.from("fixture-token");
    session.revokedAt = new Date();
    provider.revokeToken.mockRejectedValueOnce(new Error("provider unavailable"));
    const event = {
      specversion: "1.0" as const,
      id: ID,
      source: "infisical",
      type: "agent-vault.github-token.revoked",
      time: new Date().toISOString(),
      data: { sessionId: ID },
      isFinalAttempt: false
    };

    await expect(service.revocationConsumer.handle([event])).resolves.toMatchObject([
      { status: EventResultStatus.Retry }
    ]);
    expect(lease.encryptedToken).not.toBeNull();
    await expect(service.revocationConsumer.handle([event])).resolves.toEqual([
      { id: ID, status: EventResultStatus.Delivered }
    ]);
    expect(lease.encryptedToken).toBeNull();
  });
});
