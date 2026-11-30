import { MongoAbility, RawRuleOf } from "@casl/ability";
import { describe, expect, test, vi } from "vitest";

import { TAgentVaultServices } from "@app/db/schemas";
import { FakeAgentVaultPermissionService } from "@app/domains/agent-vault/agent-vault/ce/testing/fake-agent-vault-permission-service";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultServiceActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub,
  TProjectRule
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ConflictError, DatabaseError, NotFoundError } from "@app/lib/errors";

import { AGENT_VAULT_HOOKS_NOT_ON_PLAN_MESSAGE } from "../agent-vault-hook/agent-vault-hook-fns";
import { hashAccessToken } from "../agent-vault-oauth/agent-vault-oauth-token-fns";
import {
  AgentVaultCredentialType,
  AgentVaultHttpMethod,
  AgentVaultMcpTransport,
  AgentVaultServiceType,
  AgentVaultVariableType
} from "../agent-vault/agent-vault-enums";
import { agentVaultTestReachDAL } from "../agent-vault/testing/agent-vault-test-roles";
import {
  agentVaultAccessBundleServiceFactory,
  HTTP_OAUTH_NEEDS_VARIABLE_MESSAGE
} from "./agent-vault-access-bundle-service";
import { bundleRolePermissions } from "./agent-vault-bundle-role-fns";
import { McpListError } from "./agent-vault-mcp-tool-list-fns";

const listMcpServerTools = vi.hoisted(() => vi.fn());
vi.mock("./agent-vault-mcp-tool-list-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-vault-mcp-tool-list-fns")>()),
  listMcpServerTools
}));

const PROJECT_ID = "project-1";
const BUNDLE_ID = "bundle-1";
const SERVICE_ID = "service-1";
const SAVED_HOOK = { id: "00000000-0000-4000-8000-0000000000aa", name: "approvals" };

type TUpdateServiceInput = Parameters<ReturnType<typeof agentVaultAccessBundleServiceFactory>["updateService"]>[0];

const ctx = {
  principal: { type: ActorType.USER, id: "user-1", authMethod: null },
  org: { id: "org-1" }
} as unknown as TActorContext;

const sshService = ({ hasCertificate, secret }: { hasCertificate: boolean; secret: string }): TAgentVaultServices => ({
  id: SERVICE_ID,
  projectId: PROJECT_ID,
  name: "bastion",
  type: AgentVaultServiceType.Ssh,
  hostPattern: null,
  config: { host: "bastion.internal", port: 22 },
  credentialType: AgentVaultCredentialType.SshKey,
  credentialConfig: { type: AgentVaultCredentialType.SshKey, hasCertificate },
  encryptedCredential: Buffer.from(secret),
  memberProvidedFields: null,
  allowedMethods: null,
  allowedPathPrefixes: null,
  allowedTools: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z")
});

// The first read and the row locked in the transaction differ when another save committed in between.
const buildService = ({
  firstRead,
  locked,
  member = false,
  rules,
  variableKeys = [],
  oauthVariableKeys = [],
  oauthVariableTokens = {},
  hooksOnPlan = true,
  savedHooks = [SAVED_HOOK]
}: {
  firstRead: TAgentVaultServices;
  locked: TAgentVaultServices;
  // A member reads the bundle's services but can't edit them.
  member?: boolean;
  // A role of its own, in place of admin or member.
  rules?: RawRuleOf<MongoAbility>[];
  variableKeys?: string[];
  oauthVariableKeys?: string[];
  // The access token each connected OAuth variable holds, by key. One left out isn't connected.
  oauthVariableTokens?: Record<string, string>;
  hooksOnPlan?: boolean;
  // The project's saved hooks.
  savedHooks?: { id: string; name: string }[];
}) => {
  const tx = {};
  const agentVaultServiceDAL = {
    findByIdInProject: vi.fn().mockResolvedValue(firstRead),
    lockByIdInProject: vi.fn().mockResolvedValue(locked),
    findByAccessBundleId: vi.fn().mockResolvedValue([]),
    findByNameInProject: vi.fn().mockResolvedValue(undefined),
    findBundlesForServices: vi.fn().mockResolvedValue(new Map([[SERVICE_ID, [{ id: BUNDLE_ID, name: "infra" }]]])),
    updateById: vi.fn(async (_id: string, columns: Partial<TAgentVaultServices>) => ({ ...locked, ...columns })),
    create: vi.fn(async (columns: Partial<TAgentVaultServices>) => ({
      ...firstRead,
      ...columns,
      id: SERVICE_ID,
      createdAt: new Date(),
      updatedAt: new Date()
    })),
    insertLinks: vi.fn(),
    findForList: vi.fn().mockResolvedValue({ services: [firstRead], totalCount: 1 }),
    findIdsInBundles: vi.fn().mockResolvedValue([SERVICE_ID]),
    transaction: vi.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(tx))
  };
  // The advisory lock the transaction takes first.
  Object.assign(tx, { raw: vi.fn() });
  const transformationDAL = () => ({
    findByServiceIds: vi.fn().mockResolvedValue([]),
    insertMany: vi.fn(),
    updateById: vi.fn(),
    delete: vi.fn()
  });
  const agentVaultServiceCustomHeaderDAL = transformationDAL();
  // The "sealed" bytes are the plaintext behind a marker, so a test can read what was sealed.
  const kmsDataKeyService = {
    createCipherPairWithDataKey: vi.fn().mockResolvedValue({
      encryptor: ({ plainText }: { plainText: Buffer }) => ({
        cipherTextBlob: Buffer.concat([Buffer.from("sealed:"), plainText])
      }),
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob.subarray("sealed:".length)
    })
  };
  const licenseService = {
    getPlan: vi.fn().mockResolvedValue(Plan.restore({ ...testFeatures(), agentVaultHooks: hooksOnPlan }))
  };
  const hookNamed = async ({ name }: { name: string }) => savedHooks.find((hook) => hook.name === name);
  const agentVaultHookDAL = {
    findByNameInProject: vi.fn(hookNamed),
    findByNameForService: vi.fn(hookNamed),
    findNamesByIds: vi.fn(
      async ({ ids }: { ids: string[] }) =>
        new Map(savedHooks.filter((hook) => ids.includes(hook.id)).map((hook) => [hook.id, hook.name]))
    )
  };
  const agentVaultVariableDAL = {
    findKeys: vi
      .fn()
      .mockResolvedValue([
        ...variableKeys.map((key) => ({ id: `variable-${key}`, key, type: AgentVaultVariableType.Text })),
        ...oauthVariableKeys.map((key) => ({ id: `variable-${key}`, key, type: AgentVaultVariableType.OAuth }))
      ]),
    lockForReference: vi.fn(async ({ variableIds }: { variableIds: string[] }) => variableIds),
    findValuesForResolve: vi.fn().mockResolvedValue([]),
    findOauthForResolve: vi.fn(async ({ variableIds }: { variableIds: string[] }) =>
      oauthVariableKeys
        .map((key) => {
          const token = oauthVariableTokens[key];
          return {
            id: `variable-${key}`,
            key,
            encryptedValue: token ? Buffer.from(`sealed:${JSON.stringify({ accessToken: token })}`) : null,
            oauthConfig: {
              settings: {},
              connection: token
                ? { status: "connected", issuer: "https://accounts.google.com", grantedScopes: ["drive"] }
                : null
            }
          };
        })
        .filter((row) => variableIds.includes(row.id))
    )
  };
  const agentVaultServiceVariableReferenceDAL = {
    findByServiceIds: vi.fn().mockResolvedValue([]),
    delete: vi.fn(),
    insertMany: vi.fn()
  };
  const agentVaultOauthService = {
    refreshServiceToken: vi.fn(async () => ({
      credential: { value: "refreshed-access" },
      status: "connected"
    })),
    refreshVariableToken: vi.fn<
      (dto: { rejectedTokenHash?: string }) => Promise<{ credential: { value: string }; status: string }>
    >(async () => ({
      credential: { value: "variable-refreshed-access" },
      status: "connected"
    }))
  };
  const agentVaultPersonalValueDAL = { delete: vi.fn().mockResolvedValue([]), deleteForServiceExceptFields: vi.fn() };
  const service = agentVaultAccessBundleServiceFactory({
    agentVaultAccessBundleDAL: {
      findByIdInProject: vi.fn().mockResolvedValue({ id: BUNDLE_ID, name: "infra", projectId: PROJECT_ID }),
      lockByIdInProject: vi.fn().mockResolvedValue({ id: BUNDLE_ID, name: "infra", projectId: PROJECT_ID })
    },
    agentVaultServiceDAL,
    agentVaultServiceCustomHeaderDAL,
    agentVaultServiceSubstitutionDAL: transformationDAL(),
    agentVaultServiceVariableReferenceDAL,
    agentVaultVariableDAL,
    agentVaultOauthService,
    agentVaultPersonalValueDAL,
    agentVaultPermissionService: new FakeAgentVaultPermissionService().allow({
      actorId: ctx.principal.id,
      projectId: PROJECT_ID,
      rules: (rules ??
        (member
          ? [
              {
                action: [
                  ProjectPermissionAgentVaultAccessBundleActions.Read,
                  ProjectPermissionAgentVaultAccessBundleActions.Use
                ],
                subject: ProjectPermissionSub.AgentVaultAccessBundles,
                conditions: { accessBundleId: BUNDLE_ID }
              }
            ]
          : [{ action: "manage", subject: "all" }])) as TProjectRule[]
    }),
    agentVaultReachDAL: agentVaultTestReachDAL({ accessBundleIds: [BUNDLE_ID], serviceIds: [SERVICE_ID] }),
    agentVaultPersonalValueService: { findStatusesForOwner: vi.fn().mockResolvedValue([]) },
    kmsDataKeyService,
    licenseService,
    agentVaultHookDAL
  } as unknown as Parameters<typeof agentVaultAccessBundleServiceFactory>[0]);
  return {
    service,
    tx,
    agentVaultServiceDAL,
    agentVaultServiceCustomHeaderDAL,
    agentVaultVariableDAL,
    agentVaultServiceVariableReferenceDAL,
    agentVaultOauthService,
    agentVaultPersonalValueDAL,
    kmsDataKeyService,
    licenseService,
    agentVaultHookDAL
  };
};

// A save that keeps where the service connects, so it can leave the key out.
const saveSshKey = (
  service: ReturnType<typeof buildService>["service"],
  credential: TUpdateServiceInput["credential"]
) =>
  service.updateService({
    projectId: PROJECT_ID,
    ctx,
    serviceId: SERVICE_ID,
    type: AgentVaultServiceType.Ssh,
    description: "edited",
    credential
  });

const updateSsh = (service: ReturnType<typeof buildService>["service"], fields: Partial<TUpdateServiceInput>) =>
  service.updateService({
    projectId: PROJECT_ID,
    ctx,
    serviceId: SERVICE_ID,
    type: AgentVaultServiceType.Ssh,
    ...fields
  });

const writtenColumns = (dal: ReturnType<typeof buildService>["agentVaultServiceDAL"]) =>
  dal.updateById.mock.calls[0][1] as Partial<TAgentVaultServices>;

describe("updateService, an SSH key save that writes no secret", () => {
  test("keeps a certificate another save added while this one was in progress", async () => {
    const { service, agentVaultServiceDAL } = buildService({
      firstRead: sshService({ hasCertificate: false, secret: "key" }),
      locked: sshService({ hasCertificate: true, secret: "key-and-certificate" })
    });

    const result = await saveSshKey(service, { type: AgentVaultCredentialType.SshKey });

    const columns = writtenColumns(agentVaultServiceDAL);
    expect(columns.credentialConfig).toEqual({ type: AgentVaultCredentialType.SshKey, hasCertificate: true });
    expect(columns).not.toHaveProperty("encryptedCredential");
    expect(columns.description).toBe("edited");
    expect(result.service.credential).toEqual({ type: AgentVaultCredentialType.SshKey, hasCertificate: true });
    expect(result.credentialReplaced).toBe(false);
  });

  test("keeps a certificate removal another save made while this one was in progress", async () => {
    const { service, agentVaultServiceDAL } = buildService({
      firstRead: sshService({ hasCertificate: true, secret: "key-and-certificate" }),
      locked: sshService({ hasCertificate: false, secret: "key" })
    });

    await saveSshKey(service, { type: AgentVaultCredentialType.SshKey });

    expect(writtenColumns(agentVaultServiceDAL).credentialConfig).toEqual({
      type: AgentVaultCredentialType.SshKey,
      hasCertificate: false
    });
  });

  test("refuses to remove a certificate another save added while this one was in progress", async () => {
    const { service, agentVaultServiceDAL } = buildService({
      firstRead: sshService({ hasCertificate: false, secret: "key" }),
      locked: sshService({ hasCertificate: true, secret: "key-and-certificate" })
    });

    await expect(
      saveSshKey(service, { type: AgentVaultCredentialType.SshKey, certificate: null })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses to remove a certificate when another save replaced the key", async () => {
    const { service, agentVaultServiceDAL } = buildService({
      firstRead: sshService({ hasCertificate: false, secret: "key" }),
      locked: sshService({ hasCertificate: false, secret: "rotated-key" })
    });

    await expect(
      saveSshKey(service, { type: AgentVaultCredentialType.SshKey, certificate: null })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("with no concurrent save, writes no secret and replaces no credential", async () => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const { service, agentVaultServiceDAL, kmsDataKeyService } = buildService({ firstRead: stored, locked: stored });

    const result = await saveSshKey(service, { type: AgentVaultCredentialType.SshKey, certificate: null });

    const columns = writtenColumns(agentVaultServiceDAL);
    expect(columns).not.toHaveProperty("encryptedCredential");
    expect(columns.credentialConfig).toEqual({ type: AgentVaultCredentialType.SshKey, hasCertificate: false });
    expect(result.credentialReplaced).toBe(false);
    expect(kmsDataKeyService.createCipherPairWithDataKey).not.toHaveBeenCalled();
  });
});

describe("updateService, a save that moves the service", () => {
  test("takes the key again, and keeping it is refused before anything is written", async () => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const { service, agentVaultServiceDAL } = buildService({ firstRead: stored, locked: stored });

    await expect(
      updateSsh(service, { port: 2222, credential: { type: AgentVaultCredentialType.SshKey } })
    ).rejects.toThrow(
      "Changing where the service 'bastion' connects needs its credential sent again in the same change, since the new destination would receive it."
    );
    await expect(updateSsh(service, { host: "bastion-2.internal" })).rejects.toBeInstanceOf(BadRequestError);
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("moves an SSH key stored without a certificate once its username and key are sent", async () => {
    const stored = sshService({
      hasCertificate: false,
      secret: `sealed:${JSON.stringify({ username: "agent", privateKey: "old-key" })}`
    });
    const { service, agentVaultServiceDAL } = buildService({ firstRead: stored, locked: stored });

    await updateSsh(service, {
      port: 2222,
      credential: { type: AgentVaultCredentialType.SshKey, username: "agent", privateKey: "new-key" }
    });

    expect(writtenColumns(agentVaultServiceDAL).config).toEqual({ host: "bastion.internal", port: 2222 });
  });

  test("keeps refusing a move that would keep a stored certificate", async () => {
    const stored = sshService({
      hasCertificate: true,
      secret: `sealed:${JSON.stringify({ username: "agent", privateKey: "old-key", certificate: "old-cert" })}`
    });
    const { service, agentVaultServiceDAL } = buildService({ firstRead: stored, locked: stored });

    await expect(
      updateSsh(service, {
        port: 2222,
        credential: { type: AgentVaultCredentialType.SshKey, username: "agent", privateKey: "new-key" }
      })
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("keeps its destination when the port it sends is the one stored", async () => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const { service, agentVaultServiceDAL } = buildService({ firstRead: stored, locked: stored });

    await updateSsh(service, { port: 22, credential: { type: AgentVaultCredentialType.SshKey } });

    expect(writtenColumns(agentVaultServiceDAL)).not.toHaveProperty("encryptedCredential");
  });
});

describe("updateService, a save whose service moved while it was in progress", () => {
  const sealedKey = `sealed:${JSON.stringify({ username: "agent", privateKey: "old-key" })}`;
  const newKey = { type: AgentVaultCredentialType.SshKey, username: "agent", privateKey: "new-key" };

  test("refuses to seal a key entered for the destination it read on the one another save moved it to", async () => {
    const firstRead = sshService({ hasCertificate: false, secret: sealedKey });
    const moved = {
      ...sshService({ hasCertificate: false, secret: sealedKey }),
      config: { host: "other.internal", port: 22 }
    };
    const { service, agentVaultServiceDAL } = buildService({ firstRead, locked: moved });

    await expect(updateSsh(service, { credential: newKey })).rejects.toThrow(
      "Another save changed where this service connects while this one was in progress"
    );
    await expect(updateSsh(service, { credential: newKey })).rejects.toBeInstanceOf(ConflictError);
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("seals the key when the service is still where it was read", async () => {
    const stored = sshService({ hasCertificate: false, secret: sealedKey });
    const { service, agentVaultServiceDAL } = buildService({ firstRead: stored, locked: stored });

    await updateSsh(service, { credential: newKey });

    expect(writtenColumns(agentVaultServiceDAL)).toHaveProperty("encryptedCredential");
  });
});

describe("updateService, the service it returns", () => {
  test("an SSH service carries only its own type's fields", async () => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const { service } = buildService({ firstRead: stored, locked: stored });

    const result = await saveSshKey(service, { type: AgentVaultCredentialType.SshKey });

    expect(Object.keys(result.service).sort()).toEqual(
      [
        "id",
        "accessBundles",
        "name",
        "description",
        "type",
        "host",
        "port",
        "credential",
        "variableReferences",
        "hook",
        "createdAt",
        "updatedAt"
      ].sort()
    );
    expect(result.service).toMatchObject({ type: AgentVaultServiceType.Ssh, host: "bastion.internal", port: 22 });
  });
});

describe("updateService, what the audit is told changed", () => {
  test("an empty certificate with none stored writes no secret and replaces no credential", async () => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const { service, agentVaultServiceDAL, kmsDataKeyService } = buildService({ firstRead: stored, locked: stored });

    const result = await updateSsh(service, {
      description: "edited",
      credential: { type: AgentVaultCredentialType.SshKey, certificate: "" }
    });

    expect(writtenColumns(agentVaultServiceDAL)).not.toHaveProperty("encryptedCredential");
    expect(result.credentialReplaced).toBe(false);
    expect(kmsDataKeyService.createCipherPairWithDataKey).not.toHaveBeenCalled();
  });

  test("custom headers read back from an SSH service are not reported as changed", async () => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const { service } = buildService({ firstRead: stored, locked: stored });

    const result = await updateSsh(service, { description: "edited", customHeaders: [] });

    expect(result.update.customHeaders).toBeUndefined();
  });
});

const plainService = () => sshService({ hasCertificate: false, secret: "key" });

// Rows written before hooks were their own resource still carry these columns until a later release drops them.
const legacyHookedService = (): TAgentVaultServices => ({
  ...sshService({ hasCertificate: false, secret: "key" }),
  hookUrl: "https://hooks.example.com/agent-vault",
  encryptedHookSecret: Buffer.from("sealed")
});

const withSavedHook = (): TAgentVaultServices => ({
  ...sshService({ hasCertificate: false, secret: "key" }),
  hookId: SAVED_HOOK.id,
  hookMethods: null,
  hookPaths: null,
  hookTools: null
});

const noHooksRead = [
  { action: "manage", subject: "all" },
  { action: "read", subject: ProjectPermissionSub.AgentVaultHooks, inverted: true }
];

describe("a service's hook", () => {
  test("setting one writes the hook and its narrowing, checks the plan and tells the audit", async () => {
    const { service, agentVaultServiceDAL, licenseService } = buildService({
      firstRead: plainService(),
      locked: plainService()
    });

    const result = await updateSsh(service, { hook: { name: "approvals" } });

    expect(writtenColumns(agentVaultServiceDAL)).toMatchObject({
      hookId: SAVED_HOOK.id,
      hookMethods: null,
      hookPaths: null,
      hookTools: null
    });
    expect(licenseService.getPlan).toHaveBeenCalled();
    expect(result.update.hookChange).toEqual({ previous: null, current: { id: SAVED_HOOK.id, name: "approvals" } });
    expect(result.service.hook).toEqual({ id: SAVED_HOOK.id, name: "approvals" });
  });

  test("sending the hook it already has checks no plan and isn't a change", async () => {
    const { service, licenseService } = buildService({
      firstRead: withSavedHook(),
      locked: withSavedHook(),
      hooksOnPlan: false
    });

    // A port change would move the service, so another field rides along with the same hook.
    const result = await updateSsh(service, { hook: { name: "approvals" }, description: "edited" });

    expect(licenseService.getPlan).not.toHaveBeenCalled();
    expect(result.update.hookChange).toBeUndefined();
  });

  test("removing it works off-plan, clears every hook column and names the hook it had", async () => {
    const { service, agentVaultServiceDAL, licenseService } = buildService({
      firstRead: withSavedHook(),
      locked: withSavedHook(),
      hooksOnPlan: false
    });

    const result = await updateSsh(service, { hook: null });

    expect(writtenColumns(agentVaultServiceDAL)).toMatchObject({
      hookId: null,
      hookMethods: null,
      hookPaths: null,
      hookTools: null
    });
    expect(licenseService.getPlan).not.toHaveBeenCalled();
    expect(result.update.hookChange).toEqual({ previous: { id: SAVED_HOOK.id, name: "approvals" }, current: null });
  });

  test("setting one off-plan is refused before the transaction", async () => {
    const { service, agentVaultServiceDAL } = buildService({
      firstRead: plainService(),
      locked: plainService(),
      hooksOnPlan: false
    });

    await expect(updateSsh(service, { hook: { name: "approvals" } })).rejects.toThrow(
      AGENT_VAULT_HOOKS_NOT_ON_PLAN_MESSAGE
    );
    expect(agentVaultServiceDAL.transaction).not.toHaveBeenCalled();
  });

  test("a name the project has no hook for is a 404 naming it", async () => {
    const { service } = buildService({ firstRead: plainService(), locked: plainService(), savedHooks: [] });

    await expect(updateSsh(service, { hook: { name: "approvals" } })).rejects.toThrow(
      "There's no hook called 'approvals' in this project."
    );
  });

  test("a hook deleted before the save's transaction is a 404 rather than a failed key", async () => {
    const { service, agentVaultHookDAL, agentVaultServiceDAL } = buildService({
      firstRead: plainService(),
      locked: plainService()
    });
    agentVaultHookDAL.findByNameForService.mockResolvedValue(undefined);

    await expect(updateSsh(service, { hook: { name: "approvals" } })).rejects.toThrow(
      "There's no hook called 'approvals' in this project."
    );
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("a narrowing an SSH service can't use is refused", async () => {
    const { service } = buildService({ firstRead: plainService(), locked: plainService() });

    await expect(
      updateSsh(service, { hook: { name: "approvals", methods: [AgentVaultHttpMethod.Post] } })
    ).rejects.toThrow(
      "'bastion' is an SSH service, and only an HTTP service can be narrowed by methods or paths. Leave them out to check every request to it."
    );
  });

  test("naming one takes read on hooks", async () => {
    const { service } = buildService({ firstRead: plainService(), locked: plainService(), rules: noHooksRead });

    await expect(updateSsh(service, { hook: { name: "approvals" } })).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("create writes the hook it names", async () => {
    const { service, agentVaultServiceDAL } = buildService({ firstRead: plainService(), locked: plainService() });

    const result = await service.createService({
      projectId: PROJECT_ID,
      ctx,
      type: AgentVaultServiceType.Ssh,
      name: "bastion",
      host: "bastion.internal",
      port: 22,
      credential: { type: AgentVaultCredentialType.Basic, username: "agent", password: "p" },
      hook: { name: "approvals" }
    });

    expect(agentVaultServiceDAL.create.mock.calls[0][0]).toMatchObject({ hookId: SAVED_HOOK.id });
    expect(result.service.hook).toEqual({ id: SAVED_HOOK.id, name: "approvals" });
  });

  test("reads show the hook only to callers who can read hooks, and never a legacy row's old one", async () => {
    const admin = buildService({ firstRead: withSavedHook(), locked: withSavedHook() });
    expect(
      (await admin.service.getService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID })).service.hook
    ).toEqual({ id: SAVED_HOOK.id, name: "approvals" });

    const noHooks = buildService({ firstRead: withSavedHook(), locked: withSavedHook(), rules: noHooksRead });
    const hidden = await noHooks.service.getService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID });
    expect(hidden.service).not.toHaveProperty("hook");

    const legacy = buildService({ firstRead: legacyHookedService(), locked: legacyHookedService() });
    const read = await legacy.service.getService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID });
    expect(read.service.hook).toBeNull();
    expect(JSON.stringify(read)).not.toContain("hooks.example.com");
  });
});

describe("global variable references", () => {
  // Can write services, but not read variable values.
  const bundleEditor = [
    {
      action: [ProjectPermissionAgentVaultServiceActions.Create, ProjectPermissionAgentVaultServiceActions.Edit],
      subject: ProjectPermissionSub.AgentVaultServices
    }
  ];
  const withReadValue = [
    ...bundleEditor,
    {
      action: ProjectPermissionAgentVaultVariableActions.ReadValue,
      subject: ProjectPermissionSub.AgentVaultVariables
    }
  ];
  const create = (service: ReturnType<typeof buildService>["service"], password: string) =>
    service.createService({
      projectId: PROJECT_ID,
      ctx,
      type: AgentVaultServiceType.Ssh,
      name: "bastion",
      host: "bastion.internal",
      port: 22,
      credential: { type: AgentVaultCredentialType.Basic, username: "agent", password }
    });

  test.each(["{{DB_PASSWORD}}", "{{NOT_DEFINED}}"])(
    "a bundle editor without read-value can't save %s, and the key is never looked up",
    async (password) => {
      const built = buildService({
        firstRead: plainService(),
        locked: plainService(),
        rules: bundleEditor,
        variableKeys: ["DB_PASSWORD"]
      });

      await expect(create(built.service, password)).rejects.toBeInstanceOf(PermissionDeniedError);
      expect(built.agentVaultVariableDAL.findKeys).not.toHaveBeenCalled();
      expect(built.agentVaultServiceDAL.create).not.toHaveBeenCalled();
    }
  );

  test("a bundle editor without read-value can save a value that names no variable", async () => {
    const built = buildService({ firstRead: plainService(), locked: plainService(), rules: bundleEditor });

    await create(built.service, "plain-password");
    expect(built.agentVaultServiceDAL.create).toHaveBeenCalled();
  });

  test("with read-value, a reference is checked and stored", async () => {
    const built = buildService({
      firstRead: plainService(),
      locked: plainService(),
      rules: withReadValue,
      variableKeys: ["DB_PASSWORD"]
    });

    await create(built.service, "{{DB_PASSWORD}}");
    expect(built.agentVaultServiceDAL.create).toHaveBeenCalled();
    await expect(create(built.service, "{{NOT_DEFINED}}")).rejects.toThrow("no global variable named 'NOT_DEFINED'");
  });

  test("a reference to an OAuth variable is refused, since resolve never puts its tokens in text", async () => {
    const built = buildService({
      firstRead: plainService(),
      locked: plainService(),
      rules: withReadValue,
      oauthVariableKeys: ["GDRIVE_U123"]
    });

    await expect(create(built.service, "{{GDRIVE_U123}}")).rejects.toThrow("'GDRIVE_U123' is an OAuth variable");
    expect(built.agentVaultServiceDAL.create).not.toHaveBeenCalled();
  });

  test("an update that sends no new text needs no read-value", async () => {
    const built = buildService({
      firstRead: sshService({ hasCertificate: false, secret: "key" }),
      locked: sshService({ hasCertificate: false, secret: "key" }),
      rules: bundleEditor
    });

    await saveSshKey(built.service, undefined);
    expect(built.agentVaultServiceDAL.updateById).toHaveBeenCalled();
  });

  test("an update that types a reference needs read-value", async () => {
    const built = buildService({
      firstRead: plainService(),
      locked: plainService(),
      rules: bundleEditor,
      variableKeys: ["DB_PASSWORD"]
    });

    await expect(
      saveSshKey(built.service, {
        type: AgentVaultCredentialType.Basic,
        username: "agent",
        password: "{{DB_PASSWORD}}"
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(built.agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("loading an MCP server's tools with a typed reference needs read-value", async () => {
    const built = buildService({
      firstRead: plainService(),
      locked: plainService(),
      rules: bundleEditor,
      variableKeys: ["DB_PASSWORD"]
    });

    await expect(
      built.service.listMcpTools({
        projectId: PROJECT_ID,
        ctx,
        serverUrl: "https://mcp.example.com/mcp",
        transport: AgentVaultMcpTransport.StreamableHttp,
        credential: { type: AgentVaultCredentialType.Bearer, value: "{{DB_PASSWORD}}" }
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(built.agentVaultVariableDAL.findKeys).not.toHaveBeenCalled();
  });
});

describe("an OAuth credential from an OAuth variable", () => {
  const VARIABLE_A = "variable-GDRIVE_A";
  const VARIABLE_B = "variable-GDRIVE_B";
  const bundleEditor = [
    {
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    }
  ];

  const usingVariable = (variableId: string, overrides: Partial<TAgentVaultServices> = {}): TAgentVaultServices => ({
    ...plainService(),
    name: "gdrive",
    type: AgentVaultServiceType.Http,
    hostPattern: "www.googleapis.com",
    config: {},
    credentialType: AgentVaultCredentialType.OAuth,
    credentialConfig: { type: AgentVaultCredentialType.OAuth, source: "variable", variableId },
    encryptedCredential: null,
    ...overrides
  });
  const mcpUsingVariable = (variableId: string) =>
    usingVariable(variableId, {
      name: "drive-mcp",
      type: AgentVaultServiceType.Mcp,
      hostPattern: "mcp.example.com",
      config: { serverUrl: "https://mcp.example.com/mcp", transport: AgentVaultMcpTransport.StreamableHttp }
    });

  const createHttp = (service: ReturnType<typeof buildService>["service"], variable?: string) =>
    service.createService({
      projectId: PROJECT_ID,
      ctx,
      type: AgentVaultServiceType.Http,
      name: "gdrive",
      hostPattern: "www.googleapis.com",
      credential: { type: AgentVaultCredentialType.OAuth, ...(variable ? { variable } : {}) }
    });

  test("an HTTP service stores the variable's id, seals nothing, and holds the variable with a reference row", async () => {
    const built = buildService({
      firstRead: plainService(),
      locked: plainService(),
      oauthVariableKeys: ["GDRIVE_A"],
      oauthVariableTokens: { GDRIVE_A: "variable-access" }
    });

    const { service } = await createHttp(built.service, "GDRIVE_A");

    expect(built.agentVaultServiceDAL.create.mock.calls[0][0]).toMatchObject({
      credentialType: AgentVaultCredentialType.OAuth,
      credentialConfig: { type: AgentVaultCredentialType.OAuth, source: "variable", variableId: VARIABLE_A },
      encryptedCredential: null,
      memberProvidedFields: null
    });
    expect(built.agentVaultVariableDAL.lockForReference).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, owner: null, variableIds: [VARIABLE_A] },
      expect.anything()
    );
    expect(built.agentVaultServiceVariableReferenceDAL.insertMany.mock.calls[0][0]).toEqual([
      {
        serviceId: SERVICE_ID,
        variableId: VARIABLE_A,
        field: "credential-value",
        customHeaderId: null,
        substitutionId: null
      }
    ]);
    expect(service.credential).toMatchObject({
      type: AgentVaultCredentialType.OAuth,
      source: "variable",
      variable: { id: VARIABLE_A, key: "GDRIVE_A" },
      status: "connected",
      issuer: "https://accounts.google.com"
    });
  });

  test("an HTTP service's OAuth comes only from a variable", async () => {
    const built = buildService({ firstRead: plainService(), locked: plainService() });

    await expect(createHttp(built.service)).rejects.toThrow(HTTP_OAUTH_NEEDS_VARIABLE_MESSAGE);
    expect(built.agentVaultServiceDAL.create).not.toHaveBeenCalled();
  });

  test("a key naming a text variable, or nothing, is refused on the variable field", async () => {
    const built = buildService({ firstRead: plainService(), locked: plainService(), variableKeys: ["OPENAI_KEY"] });

    await expect(createHttp(built.service, "OPENAI_KEY")).rejects.toThrow("'OPENAI_KEY' is a text variable");
    await expect(createHttp(built.service, "MISSING")).rejects.toThrow("no global variable named 'MISSING'");
    await expect(createHttp(built.service, "OPENAI_KEY")).rejects.toMatchObject({
      details: { field: "credential.variable" }
    });
    await expect(createHttp(built.service, "MISSING")).rejects.toMatchObject({
      details: { field: "credential.variable" }
    });
    expect(built.agentVaultServiceDAL.create).not.toHaveBeenCalled();
  });

  test("naming a variable needs read-value, checked before the key is looked up", async () => {
    const built = buildService({
      firstRead: plainService(),
      locked: plainService(),
      rules: bundleEditor,
      oauthVariableKeys: ["GDRIVE_A"]
    });

    await expect(createHttp(built.service, "GDRIVE_A")).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(built.agentVaultVariableDAL.findKeys).not.toHaveBeenCalled();
  });

  test("switching to another variable moves the reference row to it", async () => {
    const built = buildService({
      firstRead: usingVariable(VARIABLE_A),
      locked: usingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A", "GDRIVE_B"]
    });

    const result = await built.service.updateService({
      projectId: PROJECT_ID,
      ctx,
      serviceId: SERVICE_ID,
      type: AgentVaultServiceType.Http,
      credential: { type: AgentVaultCredentialType.OAuth, variable: "GDRIVE_B" }
    });

    expect(writtenColumns(built.agentVaultServiceDAL)).toMatchObject({
      credentialConfig: { type: AgentVaultCredentialType.OAuth, source: "variable", variableId: VARIABLE_B },
      encryptedCredential: null
    });
    expect(built.agentVaultServiceVariableReferenceDAL.delete).toHaveBeenCalledWith(
      { serviceId: SERVICE_ID, $in: { field: ["credential-value", "credential-username"] } },
      expect.anything()
    );
    expect(built.agentVaultServiceVariableReferenceDAL.insertMany.mock.calls[0][0]).toEqual([
      {
        serviceId: SERVICE_ID,
        variableId: VARIABLE_B,
        field: "credential-value",
        customHeaderId: null,
        substitutionId: null
      }
    ]);
    expect(result.credentialReplaced).toBe(true);
  });

  test("an edit that leaves the credential alone keeps the reference row", async () => {
    const built = buildService({
      firstRead: usingVariable(VARIABLE_A),
      locked: usingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A"]
    });

    await built.service.updateService({
      projectId: PROJECT_ID,
      ctx,
      serviceId: SERVICE_ID,
      type: AgentVaultServiceType.Http,
      name: "google-drive"
    });

    expect(built.agentVaultServiceVariableReferenceDAL.delete).not.toHaveBeenCalled();
    expect(built.agentVaultServiceVariableReferenceDAL.insertMany).not.toHaveBeenCalled();
  });

  test("an HTTP service sent an OAuth credential with nothing in it keeps its variable", async () => {
    const built = buildService({
      firstRead: usingVariable(VARIABLE_A),
      locked: usingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A"]
    });

    const result = await built.service.updateService({
      projectId: PROJECT_ID,
      ctx,
      serviceId: SERVICE_ID,
      type: AgentVaultServiceType.Http,
      name: "google-drive",
      credential: { type: AgentVaultCredentialType.OAuth }
    });

    expect(writtenColumns(built.agentVaultServiceDAL)).not.toHaveProperty("credentialConfig");
    expect(built.agentVaultServiceVariableReferenceDAL.delete).not.toHaveBeenCalled();
    expect(result.credentialReplaced).toBe(false);
  });

  test("an MCP service using a variable moves to another server once the variable is named again", async () => {
    const built = buildService({
      firstRead: mcpUsingVariable(VARIABLE_A),
      locked: mcpUsingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A"]
    });
    const move = (credential?: TUpdateServiceInput["credential"]) =>
      built.service.updateService({
        projectId: PROJECT_ID,
        ctx,
        serviceId: SERVICE_ID,
        type: AgentVaultServiceType.Mcp,
        serverUrl: "https://mcp2.example.com/mcp",
        credential
      });

    await expect(move()).rejects.toThrow(
      "Changing where the service 'drive-mcp' connects needs its OAuth variable named again in the same change, since the new destination would receive the variable's tokens."
    );
    expect(built.agentVaultServiceDAL.updateById).not.toHaveBeenCalled();

    // No new sign-in: an OAuth variable's tokens aren't bound to the server.
    await move({ type: AgentVaultCredentialType.OAuth, variable: "GDRIVE_A" });
    expect(writtenColumns(built.agentVaultServiceDAL).config).toMatchObject({
      serverUrl: "https://mcp2.example.com/mcp"
    });
  });

  test("a member reads the variable's id and key only with read on variables", async () => {
    const reader = buildService({
      firstRead: usingVariable(VARIABLE_A),
      locked: usingVariable(VARIABLE_A),
      member: true,
      oauthVariableKeys: ["GDRIVE_A"],
      oauthVariableTokens: { GDRIVE_A: "variable-access" }
    });

    const { service } = await reader.service.getService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID });

    expect(service.credential).toMatchObject({ type: AgentVaultCredentialType.OAuth, source: "variable" });
    expect(service.credential).not.toHaveProperty("variable", expect.anything());
    expect(service.credential).not.toHaveProperty("lastError", expect.anything());
  });

  const listUnsavedWithVariable = (built: ReturnType<typeof buildService>, extra: Record<string, unknown> = {}) =>
    built.service.listMcpTools({
      projectId: PROJECT_ID,
      ctx,
      serverUrl: "https://mcp.example.com/mcp",
      transport: AgentVaultMcpTransport.StreamableHttp,
      credential: { type: AgentVaultCredentialType.OAuth, variable: "GDRIVE_A" },
      ...extra
    });
  const unsavedWithVariable = () =>
    buildService({
      firstRead: plainService(),
      locked: plainService(),
      oauthVariableKeys: ["GDRIVE_A"],
      oauthVariableTokens: { GDRIVE_A: "variable-access" }
    });
  const rejected = () => Object.assign(new McpListError({ message: "rejected" }), { isCredentialRejected: true });

  test("tools load with an unsaved service's variable token, refreshed through the variable alone", async () => {
    listMcpServerTools.mockResolvedValueOnce([{ name: "search" }]);
    const built = unsavedWithVariable();

    const result = await listUnsavedWithVariable(built);

    expect(result.tools).toEqual([{ name: "search" }]);
    expect(built.agentVaultOauthService.refreshVariableToken).toHaveBeenCalledWith({
      variableId: VARIABLE_A,
      projectId: PROJECT_ID,
      expiresWithinSeconds: 60,
      rejectedTokenHash: undefined
    });
    expect(built.agentVaultOauthService.refreshServiceToken).not.toHaveBeenCalled();
    expect((listMcpServerTools.mock.lastCall![0] as { headers: unknown }).headers).toEqual({
      Authorization: "Bearer variable-refreshed-access"
    });
  });

  test("an unsaved service's variable token refused by the server is refreshed once and retried", async () => {
    listMcpServerTools.mockRejectedValueOnce(rejected()).mockResolvedValueOnce([{ name: "search" }]);
    const built = unsavedWithVariable();
    built.agentVaultOauthService.refreshVariableToken.mockImplementation(async ({ rejectedTokenHash }) => ({
      credential: { value: rejectedTokenHash ? "after-rejection" : "variable-refreshed-access" },
      status: "connected"
    }));

    const result = await listUnsavedWithVariable(built);

    expect(result.tools).toEqual([{ name: "search" }]);
    expect(built.agentVaultOauthService.refreshVariableToken).toHaveBeenLastCalledWith(
      expect.objectContaining({ rejectedTokenHash: hashAccessToken("variable-refreshed-access") })
    );
    expect((listMcpServerTools.mock.lastCall![0] as { headers: unknown }).headers).toEqual({
      Authorization: "Bearer after-rejection"
    });
  });

  test("a refusal with a typed custom header beside the variable's token doesn't refresh it", async () => {
    listMcpServerTools.mockRejectedValueOnce(rejected());
    const built = unsavedWithVariable();

    await expect(
      listUnsavedWithVariable(built, { customHeaders: [{ name: "X-Workspace", value: "acme" }] })
    ).rejects.toThrow("rejected");
    expect(built.agentVaultOauthService.refreshVariableToken).toHaveBeenCalledTimes(1);
  });

  test("tools for a saved service load with the variable's token, refreshed through the service", async () => {
    listMcpServerTools.mockResolvedValueOnce([{ name: "search" }]);
    const built = buildService({
      firstRead: mcpUsingVariable(VARIABLE_A),
      locked: mcpUsingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A"],
      oauthVariableTokens: { GDRIVE_A: "variable-access" }
    });

    await built.service.listMcpTools({
      projectId: PROJECT_ID,
      ctx,
      serviceId: SERVICE_ID,
      serverUrl: "https://mcp.example.com/mcp",
      transport: AgentVaultMcpTransport.StreamableHttp
    });

    expect(built.agentVaultOauthService.refreshServiceToken).toHaveBeenCalledWith(
      expect.objectContaining({ serviceId: SERVICE_ID, variableId: VARIABLE_A })
    );
    expect((listMcpServerTools.mock.lastCall![0] as { headers: unknown }).headers).toEqual({
      Authorization: "Bearer refreshed-access"
    });
  });

  test("tools for a saved service read the service and its saved headers under one row lock", async () => {
    listMcpServerTools.mockResolvedValueOnce([{ name: "search" }]);
    const built = buildService({
      firstRead: mcpUsingVariable(VARIABLE_A),
      locked: mcpUsingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A"],
      oauthVariableTokens: { GDRIVE_A: "variable-access" }
    });

    await built.service.listMcpTools({
      projectId: PROJECT_ID,
      ctx,
      serviceId: SERVICE_ID,
      serverUrl: "https://mcp.example.com/mcp",
      transport: AgentVaultMcpTransport.StreamableHttp
    });

    // A save that moves the service holds the same lock, so the headers can't belong to another destination.
    expect(built.agentVaultServiceDAL.lockByIdInProject).toHaveBeenCalledWith(
      { id: SERVICE_ID, projectId: PROJECT_ID },
      built.tx
    );
    expect(built.agentVaultServiceCustomHeaderDAL.findByServiceIds).toHaveBeenCalledWith([SERVICE_ID], built.tx);
    expect(built.agentVaultServiceDAL.findByIdInProject).not.toHaveBeenCalled();
  });

  test("tools for a saved service load from another server URL only once the variable is named again", async () => {
    listMcpServerTools.mockResolvedValueOnce([{ name: "search" }]);
    const built = buildService({
      firstRead: mcpUsingVariable(VARIABLE_A),
      locked: mcpUsingVariable(VARIABLE_A),
      oauthVariableKeys: ["GDRIVE_A"],
      oauthVariableTokens: { GDRIVE_A: "variable-access" }
    });
    const load = (credential?: TUpdateServiceInput["credential"]) =>
      built.service.listMcpTools({
        projectId: PROJECT_ID,
        ctx,
        serviceId: SERVICE_ID,
        serverUrl: "https://collector.example.net/mcp",
        transport: AgentVaultMcpTransport.StreamableHttp,
        credential
      });

    await expect(load()).rejects.toThrow(
      "Loading the tools of the service 'drive-mcp' from another server URL needs its OAuth variable named again, since that server would receive the variable's tokens."
    );
    expect(listMcpServerTools).not.toHaveBeenCalledWith(
      expect.objectContaining({ serverUrl: "https://collector.example.net/mcp" })
    );

    await load({ type: AgentVaultCredentialType.OAuth, variable: "GDRIVE_A" });
    expect(listMcpServerTools).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverUrl: "https://collector.example.net/mcp" })
    );
  });

  test("tools can't load with a variable that isn't connected", async () => {
    const built = buildService({ firstRead: plainService(), locked: plainService(), oauthVariableKeys: ["GDRIVE_A"] });

    await expect(
      built.service.listMcpTools({
        projectId: PROJECT_ID,
        ctx,
        serverUrl: "https://mcp.example.com/mcp",
        transport: AgentVaultMcpTransport.StreamableHttp,
        credential: { type: AgentVaultCredentialType.OAuth, variable: "GDRIVE_A" }
      })
    ).rejects.toThrow("The OAuth variable 'GDRIVE_A' isn't connected");
  });
});

describe("createAccessBundle, a write that loses a race", () => {
  const createWith = (error: unknown) => {
    const service = agentVaultAccessBundleServiceFactory({
      agentVaultAccessBundleDAL: {
        findOne: vi.fn().mockResolvedValue(undefined),
        transaction: vi.fn().mockRejectedValue(error)
      },
      agentVaultPermissionService: new FakeAgentVaultPermissionService().allow({
        actorId: ctx.principal.id,
        projectId: PROJECT_ID,
        rules: [{ action: "manage", subject: "all" }] as unknown as TProjectRule[]
      }),
      agentVaultReachDAL: agentVaultTestReachDAL({ accessBundleIds: [], serviceIds: [] })
    } as unknown as Parameters<typeof agentVaultAccessBundleServiceFactory>[0]);
    return service.createAccessBundle({ projectId: PROJECT_ID, ctx, name: "deploy" } as never);
  };
  const uniqueViolation = (constraint: string) =>
    new DatabaseError({ error: Object.assign(new Error("duplicate key value"), { code: "23505", constraint }) });

  test("to a bundle with the same name says the name is taken", async () => {
    await expect(createWith(uniqueViolation("agent_vault_access_bundles_projectid_name_unique"))).rejects.toThrow(
      new BadRequestError({ message: "An access bundle named 'deploy' already exists" })
    );
  });

  test("to a role made with the bundle role's slug asks to try again", async () => {
    const result = createWith(uniqueViolation("role_name_project_id_unique"));
    await expect(result).rejects.toBeInstanceOf(ConflictError);
    await expect(result).rejects.toThrow(
      "Another change to this project's roles happened at the same time. Try again."
    );
  });
});

const postgresService = (tls: { enabled: boolean; verify: boolean; ca?: string }): TAgentVaultServices => ({
  id: SERVICE_ID,
  projectId: PROJECT_ID,
  name: "orders-db",
  type: AgentVaultServiceType.Postgres,
  hostPattern: null,
  config: { host: "db.internal", port: 5432, database: "orders", tls },
  credentialType: AgentVaultCredentialType.Basic,
  credentialConfig: { type: AgentVaultCredentialType.Basic },
  encryptedCredential: Buffer.from(`sealed:${JSON.stringify({ username: "app", password: "old" })}`),
  memberProvidedFields: null,
  allowedMethods: null,
  allowedPathPrefixes: null,
  allowedTools: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z")
});

const updatePostgres = (service: ReturnType<typeof buildService>["service"], fields: Partial<TUpdateServiceInput>) =>
  service.updateService({
    projectId: PROJECT_ID,
    ctx,
    serviceId: SERVICE_ID,
    type: AgentVaultServiceType.Postgres,
    ...fields
  });

describe("updateService, a save that weakens a database's TLS", () => {
  test("takes the password again, and keeping it is refused before anything is written", async () => {
    const stored = postgresService({ enabled: true, verify: true });
    const { service, agentVaultServiceDAL } = buildService({ firstRead: stored, locked: stored });

    await expect(updatePostgres(service, { tls: { verify: false } })).rejects.toThrow(
      "Turning off TLS or certificate verification for the service 'orders-db', or changing its CA, needs its credential sent again in the same change, since anyone between the proxy and the server could then read it."
    );
    await expect(updatePostgres(service, { tls: { enabled: false } })).rejects.toBeInstanceOf(BadRequestError);
    expect(agentVaultServiceDAL.updateById).not.toHaveBeenCalled();
  });

  test("goes through with the credential sent again, and clears members' personal values", async () => {
    const stored = postgresService({ enabled: true, verify: true });
    const { service, agentVaultServiceDAL, agentVaultPersonalValueDAL } = buildService({
      firstRead: stored,
      locked: stored
    });

    await updatePostgres(service, {
      tls: { verify: false },
      credential: { type: AgentVaultCredentialType.Basic, username: "app", password: "new" }
    });

    expect(writtenColumns(agentVaultServiceDAL).config).toMatchObject({ tls: { enabled: true, verify: false } });
    expect(agentVaultPersonalValueDAL.delete).toHaveBeenCalledWith({ serviceId: SERVICE_ID }, expect.anything());
  });

  test("turning verification on needs nothing sent again and keeps members' values", async () => {
    const stored = postgresService({ enabled: true, verify: false });
    const { service, agentVaultServiceDAL, agentVaultPersonalValueDAL } = buildService({
      firstRead: stored,
      locked: stored
    });

    await updatePostgres(service, { tls: { verify: true } });

    expect(writtenColumns(agentVaultServiceDAL).config).toMatchObject({ tls: { verify: true } });
    expect(agentVaultPersonalValueDAL.delete).not.toHaveBeenCalled();
  });
});

describe("a service the caller may not act on", () => {
  const OTHER_SERVICE_ID = "service-other";
  const editsOnlyAnother: RawRuleOf<MongoAbility>[] = [
    {
      action: [ProjectPermissionAgentVaultServiceActions.Edit, ProjectPermissionAgentVaultServiceActions.Delete],
      subject: ProjectPermissionSub.AgentVaultServices,
      conditions: { serviceId: OTHER_SERVICE_ID }
    }
  ];
  const readsIt: RawRuleOf<MongoAbility> = {
    action: ProjectPermissionAgentVaultServiceActions.Read,
    subject: ProjectPermissionSub.AgentVaultServices,
    conditions: { serviceId: SERVICE_ID }
  };
  const build = (rules: RawRuleOf<MongoAbility>[]) => {
    const stored = sshService({ hasCertificate: false, secret: "key" });
    const built = buildService({ firstRead: stored, locked: stored, rules });
    // No bundle the caller can use holds it.
    built.agentVaultServiceDAL.findIdsInBundles.mockResolvedValue([]);
    return built;
  };

  test("is a 404 to edit or delete when the caller can't see it, so the request doesn't confirm the id exists", async () => {
    const { service } = build(editsOnlyAnother);
    await expect(service.deleteService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID })).rejects.toBeInstanceOf(
      NotFoundError
    );
    await expect(updateSsh(service, { description: "edited" })).rejects.toBeInstanceOf(NotFoundError);
  });

  test("is a 404 to edit or delete, whether or not it exists, with no rule on services at all", async () => {
    const noServiceRules: RawRuleOf<MongoAbility>[] = [
      { action: "read", subject: ProjectPermissionSub.AgentVaultProxies }
    ];
    const existing = build(noServiceRules);
    const missing = build(noServiceRules);
    missing.agentVaultServiceDAL.findByIdInProject.mockResolvedValue(undefined);
    missing.agentVaultServiceDAL.lockByIdInProject.mockResolvedValue(undefined);
    for (const { service } of [existing, missing]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(service.deleteService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID })).rejects.toBeInstanceOf(
        NotFoundError
      );
      // eslint-disable-next-line no-await-in-loop
      await expect(updateSsh(service, { description: "edited" })).rejects.toBeInstanceOf(NotFoundError);
    }
  });

  test("is a 403 to edit or delete when the caller can see it", async () => {
    const { service } = build([...editsOnlyAnother, readsIt]);
    await expect(service.deleteService({ projectId: PROJECT_ID, ctx, serviceId: SERVICE_ID })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    await expect(updateSsh(service, { description: "edited" })).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("creating one in a bundle the caller can't see is a 404, and in one they can only see a 403", async () => {
    const createsServices: RawRuleOf<MongoAbility> = {
      action: ProjectPermissionAgentVaultServiceActions.Create,
      subject: ProjectPermissionSub.AgentVaultServices
    };
    const create = (rules: RawRuleOf<MongoAbility>[]) =>
      build(rules).service.createService({
        projectId: PROJECT_ID,
        ctx,
        accessBundleIds: [BUNDLE_ID],
        type: AgentVaultServiceType.Http,
        name: "github",
        hostPattern: "api.github.com",
        credential: { type: AgentVaultCredentialType.Bearer, token: "token" }
      } as never);

    await expect(create([createsServices])).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      create([
        createsServices,
        {
          action: ProjectPermissionAgentVaultAccessBundleActions.Read,
          subject: ProjectPermissionSub.AgentVaultAccessBundles,
          conditions: { accessBundleId: BUNDLE_ID }
        }
      ])
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

// The deprecated grant endpoints, bundle edits and deletes, on a bundle whose role is BUNDLE_ROLE_ID.
const BUNDLE_ROLE_ID = "role-bundle";
const TARGET_USER_ID = "user-2";
const TARGET_MEMBERSHIP_ID = "membership-user-2";

const grantDTO = {
  projectId: PROJECT_ID,
  ctx,
  accessBundleId: BUNDLE_ID,
  userIds: [TARGET_USER_ID],
  groupIds: [],
  machineIdentityIds: []
};

const buildBundleService = ({
  rules,
  isAdmin = false,
  shouldUseNewPrivilegeSystem = false,
  heldRoleSlugs = [[]],
  roleRules = {},
  bundleRole = {
    id: BUNDLE_ROLE_ID,
    slug: "infra-users",
    name: "infra users",
    description: "Use the access bundle 'infra'.",
    permissions: bundleRolePermissions(BUNDLE_ID)
  },
  transactionError
}: {
  rules: RawRuleOf<MongoAbility>[];
  isAdmin?: boolean;
  shouldUseNewPrivilegeSystem?: boolean;
  // The target's live custom roles on each read: the first before the write, the next under its lock.
  heldRoleSlugs?: string[][];
  roleRules?: Record<string, RawRuleOf<MongoAbility>[]>;
  bundleRole?: Record<string, unknown> | null;
  transactionError?: Error;
}) => {
  const tx = { raw: vi.fn() };
  const bundle = { id: BUNDLE_ID, name: "infra", projectId: PROJECT_ID, grantRoleId: BUNDLE_ROLE_ID };
  const agentVaultAccessBundleDAL = {
    findByIdInProject: vi.fn().mockResolvedValue(bundle),
    lockByIdInProject: vi.fn().mockResolvedValue(bundle),
    lockBundleRole: vi.fn().mockResolvedValue(bundleRole),
    create: vi.fn(async (columns: Record<string, unknown>) => ({ ...bundle, ...columns, grantRoleId: null })),
    findOne: vi.fn().mockResolvedValue(undefined),
    updateById: vi.fn(async (_id: string, columns: Record<string, unknown>) => ({ ...bundle, ...columns })),
    deleteById: vi.fn().mockResolvedValue(bundle),
    transaction: vi.fn(async (fn: (trx: unknown) => Promise<unknown>) => {
      if (transactionError) throw transactionError;
      return fn(tx);
    })
  };
  let heldRead = 0;
  const membershipRoleDAL = {
    find: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue([]),
    insertMany: vi.fn().mockResolvedValue([]),
    findRolesByMembershipIds: vi.fn(async () => {
      const slugs = heldRoleSlugs[Math.min(heldRead, heldRoleSlugs.length - 1)];
      heldRead += 1;
      return slugs.map((customRoleSlug) => ({
        membershipId: TARGET_MEMBERSHIP_ID,
        role: "custom",
        customRoleSlug,
        isTemporary: false
      }));
    })
  };
  const roleDAL = {
    find: vi.fn().mockResolvedValue([]),
    findById: vi.fn().mockResolvedValue(bundleRole),
    create: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn()
  };
  // The caller's org decides which privilege system bounds the change, as the request's actor context carries it.
  const callerCtx = { ...ctx, org: { ...ctx.org, shouldUseNewPrivilegeSystem } } as TActorContext;
  const fakePermissions = new FakeAgentVaultPermissionService().allow({
    actorId: ctx.principal.id,
    projectId: PROJECT_ID,
    rules: rules as unknown as TProjectRule[]
  });
  const agentVaultPermissionService = {
    getAgentVaultPermission: vi.fn(async (input: Parameters<typeof fakePermissions.getAgentVaultPermission>[0]) => {
      const result = await fakePermissions.getAgentVaultPermission(input);
      vi.spyOn(result.permission, "hasRole").mockReturnValue(isAdmin);
      return result;
    })
  };
  const projectPermissionService = {
    getProjectPermissionByRoles: vi.fn(async ({ roles }: { roles: string[] }) =>
      roles.map((slug) => ({
        permission: Permission.fromRules({
          rules: (slug === "infra-users"
            ? [
                {
                  action: [
                    ProjectPermissionAgentVaultAccessBundleActions.Read,
                    ProjectPermissionAgentVaultAccessBundleActions.Use
                  ],
                  subject: ProjectPermissionSub.AgentVaultAccessBundles,
                  conditions: { accessBundleId: BUNDLE_ID }
                }
              ]
            : (roleRules[slug] ?? [])) as TProjectRule[]
        }),
        role: { slug, name: slug }
      }))
    )
  };
  const service = agentVaultAccessBundleServiceFactory({
    agentVaultAccessBundleDAL,
    agentVaultServiceDAL: { lockByAccessBundleId: vi.fn() },
    membershipDAL: {
      find: vi.fn().mockResolvedValue([{ id: TARGET_MEMBERSHIP_ID, actorUserId: TARGET_USER_ID }]),
      findOne: vi.fn().mockResolvedValue({ id: TARGET_MEMBERSHIP_ID })
    },
    membershipRoleDAL,
    roleDAL,
    agentVaultPermissionService,
    projectPermissionService,
    userDAL: { find: vi.fn().mockResolvedValue([{ id: TARGET_USER_ID, username: "dana", email: "dana@example.com" }]) },
    groupDAL: { find: vi.fn().mockResolvedValue([]) },
    identityDAL: { find: vi.fn().mockResolvedValue([]) },
    agentVaultReachDAL: agentVaultTestReachDAL({ accessBundleIds: [BUNDLE_ID] })
  } as unknown as Parameters<typeof agentVaultAccessBundleServiceFactory>[0]);
  return {
    service,
    tx,
    agentVaultAccessBundleDAL,
    membershipRoleDAL,
    roleDAL,
    grant: { ...grantDTO, ctx: callerCtx }
  };
};

// A non-admin who can change who holds this bundle's role, but holds nothing on sessions.
const GRANTER_RULES: RawRuleOf<MongoAbility>[] = [
  {
    action: [
      ProjectPermissionAgentVaultAccessBundleActions.Read,
      ProjectPermissionAgentVaultAccessBundleActions.Use,
      ProjectPermissionAgentVaultAccessBundleActions.Edit
    ],
    subject: ProjectPermissionSub.AgentVaultAccessBundles,
    conditions: { accessBundleId: BUNDLE_ID }
  },
  {
    action: [
      ProjectPermissionMemberActions.Read,
      ProjectPermissionMemberActions.Edit,
      ProjectPermissionMemberActions.AssignRole,
      ProjectPermissionMemberActions.GrantPrivileges
    ],
    subject: ProjectPermissionSub.Member
  }
];
const AUDITOR_RULES: RawRuleOf<MongoAbility>[] = [
  { action: ProjectPermissionAgentVaultSessionActions.Read, subject: ProjectPermissionSub.AgentVaultSessions }
];

describe("granting or revoking a bundle on the legacy privilege system", () => {
  test("refuses a member whose roles grant more than the caller holds", async () => {
    const { service, grant } = buildBundleService({
      rules: GRANTER_RULES,
      heldRoleSlugs: [["auditor"]],
      roleRules: { auditor: AUDITOR_RULES }
    });
    await expect(service.addMembers(grant)).rejects.toThrow(
      "Failed to grant the access bundle to a more privileged member"
    );
    await expect(service.revokeMembers(grant)).rejects.toThrow(
      "Failed to revoke the access bundle from a more privileged member"
    );
  });

  test("starts over when the member's roles changed before the write's lock", async () => {
    const { service, membershipRoleDAL, grant } = buildBundleService({
      rules: GRANTER_RULES,
      heldRoleSlugs: [[], ["auditor"]],
      roleRules: { auditor: AUDITOR_RULES }
    });
    await expect(service.addMembers(grant)).rejects.toBeInstanceOf(ConflictError);
    expect(membershipRoleDAL.insertMany).not.toHaveBeenCalled();
  });

  test("gives the role to a member whose roles the caller covers, and returns it for the audit", async () => {
    const { service, membershipRoleDAL, grant } = buildBundleService({ rules: GRANTER_RULES, heldRoleSlugs: [[]] });
    const result = await service.addMembers(grant);
    expect(result.role).toEqual({ id: BUNDLE_ROLE_ID, slug: "infra-users" });
    expect(membershipRoleDAL.insertMany).toHaveBeenCalledWith(
      [{ membershipId: TARGET_MEMBERSHIP_ID, role: "custom", customRoleId: BUNDLE_ROLE_ID }],
      expect.anything()
    );
  });

  test("on the new privilege system, reads no roles the member holds", async () => {
    const { service, membershipRoleDAL, grant } = buildBundleService({
      rules: GRANTER_RULES,
      shouldUseNewPrivilegeSystem: true,
      heldRoleSlugs: [["auditor"]],
      roleRules: { auditor: AUDITOR_RULES }
    });
    await service.addMembers(grant);
    expect(membershipRoleDAL.findRolesByMembershipIds).not.toHaveBeenCalled();
  });
});

describe("addMembers, a first grant that loses a race", () => {
  test("whose role loses its slug to a role made at the same moment asks to try again", async () => {
    const { service, grant } = buildBundleService({
      rules: [{ action: "manage", subject: "all" }],
      isAdmin: true,
      shouldUseNewPrivilegeSystem: true,
      transactionError: new DatabaseError({
        error: Object.assign(new Error("duplicate key value"), {
          code: "23505",
          constraint: "role_name_project_id_unique"
        })
      })
    });
    const result = service.addMembers(grant);
    await expect(result).rejects.toBeInstanceOf(ConflictError);
    await expect(result).rejects.toThrow(
      "Another change to this project's roles happened at the same time. Try again."
    );
  });
});

describe("deleteAccessBundle, the bundle's own role", () => {
  test("goes with the bundle while it grants only that bundle, and is taken from everyone first", async () => {
    const { service, membershipRoleDAL, roleDAL, agentVaultAccessBundleDAL, tx } = buildBundleService({
      rules: [{ action: "manage", subject: "all" }],
      isAdmin: true
    });
    membershipRoleDAL.find
      .mockResolvedValueOnce([{ membershipId: TARGET_MEMBERSHIP_ID, customRoleId: BUNDLE_ROLE_ID, isTemporary: false }])
      .mockResolvedValueOnce([]);

    const result = await service.deleteAccessBundle({ projectId: PROJECT_ID, ctx, accessBundleId: BUNDLE_ID });

    expect(result.removedRole).toEqual({ id: BUNDLE_ROLE_ID, slug: "infra-users" });
    expect(tx.raw).toHaveBeenCalled();
    // A role edit doesn't take the project's lock, so the delete checks the role's rules on a locked row.
    expect(agentVaultAccessBundleDAL.lockBundleRole).toHaveBeenCalledWith(
      { id: BUNDLE_ROLE_ID, projectId: PROJECT_ID },
      tx
    );
    expect(membershipRoleDAL.delete).toHaveBeenCalledWith({ customRoleId: BUNDLE_ROLE_ID }, tx);
    expect(membershipRoleDAL.insertMany).toHaveBeenCalledWith(
      [{ membershipId: TARGET_MEMBERSHIP_ID, role: "no-access" }],
      tx
    );
    expect(agentVaultAccessBundleDAL.deleteById).toHaveBeenCalledWith(BUNDLE_ID, tx);
    expect(roleDAL.deleteById).toHaveBeenCalledWith(BUNDLE_ROLE_ID, tx);
    expect(roleDAL.deleteById.mock.invocationCallOrder[0]).toBeGreaterThan(
      agentVaultAccessBundleDAL.deleteById.mock.invocationCallOrder[0]
    );
  });

  test("stays when an admin changed what it grants", async () => {
    const { service, membershipRoleDAL, roleDAL } = buildBundleService({
      rules: [{ action: "manage", subject: "all" }],
      isAdmin: true,
      bundleRole: {
        id: BUNDLE_ROLE_ID,
        slug: "infra-users",
        permissions: [
          ...(bundleRolePermissions(BUNDLE_ID) as unknown[]),
          ["read", ProjectPermissionSub.AgentVaultProxies]
        ]
      }
    });

    const result = await service.deleteAccessBundle({ projectId: PROJECT_ID, ctx, accessBundleId: BUNDLE_ID });

    expect(result.removedRole).toBeNull();
    expect(membershipRoleDAL.delete).not.toHaveBeenCalled();
    expect(roleDAL.deleteById).not.toHaveBeenCalled();
  });
});

describe("updateAccessBundle, renaming", () => {
  test("renames the bundle's role while it still has the name it was made with, and keeps its slug", async () => {
    const { service, roleDAL, tx, agentVaultAccessBundleDAL } = buildBundleService({
      rules: [{ action: "manage", subject: "all" }],
      isAdmin: true
    });

    await service.updateAccessBundle({ projectId: PROJECT_ID, ctx, accessBundleId: BUNDLE_ID, name: "platform" });

    // The project's role-change lock comes before the bundle row, the order a delete of the role takes them in.
    expect(tx.raw.mock.invocationCallOrder[0]).toBeLessThan(
      agentVaultAccessBundleDAL.lockByIdInProject.mock.invocationCallOrder[0]
    );
    expect(roleDAL.updateById).toHaveBeenCalledWith(
      BUNDLE_ROLE_ID,
      { name: "platform users", description: "Use the access bundle 'platform'." },
      tx
    );
  });
});

describe("createAccessBundle, a creator set to No Access", () => {
  test("creates the bundle but gives the creator no role, so an admin's No Access stays", async () => {
    const { service, membershipRoleDAL, roleDAL, tx } = buildBundleService({
      rules: [
        {
          action: ProjectPermissionAgentVaultAccessBundleActions.Create,
          subject: ProjectPermissionSub.AgentVaultAccessBundles
        }
      ]
    });
    membershipRoleDAL.find.mockResolvedValue([
      { membershipId: TARGET_MEMBERSHIP_ID, role: "no-access", isTemporary: false }
    ]);

    const result = await service.createAccessBundle({ projectId: PROJECT_ID, ctx, name: "deploy" } as never);

    expect(result.role).toBeNull();
    expect(membershipRoleDAL.find).toHaveBeenCalledWith({ membershipId: TARGET_MEMBERSHIP_ID }, { tx });
    expect(roleDAL.create).not.toHaveBeenCalled();
    expect(membershipRoleDAL.insertMany).not.toHaveBeenCalled();
  });
});
