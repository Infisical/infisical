import { describe, expect, test, vi } from "vitest";

import { FakeAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/testing/fake-access-bundle-permission-service";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { TProjectRule } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { ConflictError, NotFoundError } from "@app/lib/errors";

import { agentVaultTestReachDAL } from "../agent-vault/testing/agent-vault-test-roles";
import { AGENT_VAULT_HOOKS_NOT_ON_PLAN_MESSAGE } from "./agent-vault-hook-fns";
import { agentVaultHookServiceFactory } from "./agent-vault-hook-service";

const PROJECT_ID = "project-1";
const HOOK_ID = "00000000-0000-4000-8000-0000000000aa";
const HOOK_URL = "https://hooks.example.com/agent-vault";
const SECRET = "s".repeat(32);
const GITHUB = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "github",
  type: "http",
  hostPattern: "api.github.com"
};
const LINEAR = { id: "22222222-2222-4222-8222-222222222222", name: "linear", type: "mcp", hostPattern: null };

const ctx = {
  principal: { type: ActorType.USER, id: "user-1", authMethod: null },
  org: { id: "org-1" }
} as unknown as TActorContext;

const storedHook = {
  id: HOOK_ID,
  projectId: PROJECT_ID,
  name: "approvals",
  description: null,
  url: HOOK_URL,
  createdAt: new Date(),
  updatedAt: new Date()
};

type TRule = { action: string | string[]; subject: string; inverted?: boolean; conditions?: Record<string, unknown> };

const sealed = (secret: string) =>
  Buffer.concat([Buffer.from("sealed:"), Buffer.from(JSON.stringify({ value: secret }))]);

const buildService = ({
  hooksOnPlan = true,
  rules = [{ action: "manage", subject: "all" }],
  existingByName,
  stored = storedHook,
  usedBy = [LINEAR, GITHUB],
  projectServiceIds = ["service-in-granted", "service-read", "service-other"]
}: {
  hooksOnPlan?: boolean;
  rules?: TRule[];
  existingByName?: typeof storedHook;
  // null for a hook that isn't the project's.
  stored?: typeof storedHook | null;
  usedBy?: { id: string; name: string; type: string; hostPattern: string | null }[];
  projectServiceIds?: string[];
} = {}) => {
  const tx = { raw: vi.fn() };
  const agentVaultHookDAL = {
    findForList: vi.fn().mockResolvedValue({ hooks: [storedHook], totalCount: 1 }),
    findByIdInProject: vi.fn().mockResolvedValue(stored ?? undefined),
    findByNameInProject: vi.fn().mockResolvedValue(existingByName),
    lockByIdInProject: vi.fn().mockResolvedValue(stored ?? undefined),
    create: vi.fn(async (row: Record<string, unknown>) => ({ ...storedHook, ...row })),
    updateById: vi.fn(async (_id: string, row: Record<string, unknown>) => ({ ...storedHook, ...row })),
    deleteById: vi.fn(),
    findUsedBy: vi.fn(async (hookIds: string[]) => new Map(hookIds.map((id) => [id, usedBy]))),
    lockServicesUsingHook: vi.fn().mockResolvedValue(usedBy),
    detachFromServices: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx))
  };
  const licenseService = {
    getPlan: vi.fn().mockResolvedValue(Plan.restore({ ...testFeatures(), agentVaultHooks: hooksOnPlan }))
  };
  const kmsDataKeyService = {
    createCipherPairWithDataKey: vi.fn().mockResolvedValue({
      encryptor: ({ plainText }: { plainText: Buffer }) => ({
        cipherTextBlob: Buffer.concat([Buffer.from("sealed:"), plainText])
      })
    })
  };
  const service = agentVaultHookServiceFactory({
    agentVaultHookDAL,
    licenseService,
    kmsDataKeyService,
    accessBundlePermissionService: new FakeAccessBundlePermissionService().allow({
      actorId: ctx.principal.id,
      projectId: PROJECT_ID,
      rules: rules as unknown as TProjectRule[]
    }),
    agentVaultReachDAL: agentVaultTestReachDAL({
      accessBundleIds: ["bundle-granted", "bundle-other"],
      serviceIds: projectServiceIds
    }),
    agentVaultServiceDAL: {
      findIdsInBundles: async (bundleIds: string[]) =>
        bundleIds.includes("bundle-granted") ? ["service-in-granted"] : []
    }
  } as unknown as Parameters<typeof agentVaultHookServiceFactory>[0]);
  return { service, agentVaultHookDAL, licenseService, tx };
};

// Reads hooks, and can use one bundle, so the services it reaches are that bundle's.
const memberRules: TRule[] = [
  { action: "read", subject: "agent-vault-hooks" },
  {
    action: ["read", "use"],
    subject: "agent-vault-access-bundles",
    conditions: { accessBundleId: { $in: ["bundle-granted"] } }
  }
];

describe("createHook", () => {
  test("seals the secret and never returns it, and a new hook is used by nothing", async () => {
    const { service, agentVaultHookDAL } = buildService();

    const result = await service.createHook({
      projectId: PROJECT_ID,
      ctx,
      name: "approvals",
      url: HOOK_URL,
      secret: SECRET
    });

    expect(agentVaultHookDAL.create).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      name: "approvals",
      description: null,
      url: HOOK_URL,
      encryptedSecret: sealed(SECRET)
    });
    expect(result.hook).toMatchObject({ id: HOOK_ID, projectId: PROJECT_ID, usedBy: [] });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.hook).not.toHaveProperty("encryptedSecret");
  });

  test("is refused with hooks off the plan", async () => {
    const { service, agentVaultHookDAL } = buildService({ hooksOnPlan: false });

    await expect(
      service.createHook({ projectId: PROJECT_ID, ctx, name: "approvals", url: HOOK_URL, secret: SECRET })
    ).rejects.toThrow(AGENT_VAULT_HOOKS_NOT_ON_PLAN_MESSAGE);
    expect(agentVaultHookDAL.create).not.toHaveBeenCalled();
  });

  test("refuses a name the project already has", async () => {
    const { service } = buildService({ existingByName: storedHook });

    await expect(
      service.createHook({ projectId: PROJECT_ID, ctx, name: "Approvals", url: HOOK_URL, secret: SECRET })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("a member can't create one", async () => {
    const { service } = buildService({ rules: memberRules });

    await expect(
      service.createHook({ projectId: PROJECT_ID, ctx, name: "approvals", url: HOOK_URL, secret: SECRET })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("updateHook", () => {
  test("leaving out the secret keeps the stored one", async () => {
    const { service, agentVaultHookDAL } = buildService();

    const result = await service.updateHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID, url: HOOK_URL });

    const written = agentVaultHookDAL.updateById.mock.calls[0][1];
    expect(written).toEqual({ url: HOOK_URL });
    expect(result.secretReplaced).toBe(false);
    expect(result.hook.usedBy).toEqual([LINEAR, GITHUB]);
  });

  test("a new secret is sealed and reported as replaced", async () => {
    const { service, agentVaultHookDAL } = buildService();

    const result = await service.updateHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID, secret: SECRET });

    expect(agentVaultHookDAL.updateById.mock.calls[0][1]).toEqual({ encryptedSecret: sealed(SECRET) });
    expect(result.secretReplaced).toBe(true);
  });

  test("with hooks off the plan, the URL and secret can't change but the name and description can", async () => {
    const off = () => buildService({ hooksOnPlan: false });
    const update = (fields: Record<string, unknown>) =>
      off().service.updateHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID, ...fields });

    await expect(update({ url: "https://hooks.example.com/other" })).rejects.toThrow(
      AGENT_VAULT_HOOKS_NOT_ON_PLAN_MESSAGE
    );
    await expect(update({ secret: SECRET })).rejects.toThrow(AGENT_VAULT_HOOKS_NOT_ON_PLAN_MESSAGE);

    const renamed = off();
    await renamed.service.updateHook({
      projectId: PROJECT_ID,
      ctx,
      hookId: HOOK_ID,
      name: "gate",
      description: "Asks before deploys",
      url: HOOK_URL
    });
    expect(renamed.licenseService.getPlan).not.toHaveBeenCalled();
  });

  test("a rename to a name another hook has is a conflict", async () => {
    const { service } = buildService({ existingByName: { ...storedHook, id: "other" } });

    await expect(
      service.updateHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID, name: "taken" })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("a hook deleted while the update waited is a 404", async () => {
    const { service, agentVaultHookDAL } = buildService();
    agentVaultHookDAL.lockByIdInProject.mockResolvedValue(undefined);

    await expect(
      service.updateHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID, name: "gate" })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(agentVaultHookDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("deleteHook", () => {
  test("works while services use it, takes it off them and names them, without checking the plan", async () => {
    const { service, agentVaultHookDAL, licenseService } = buildService({ hooksOnPlan: false });

    const result = await service.deleteHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID });

    expect(agentVaultHookDAL.detachFromServices).toHaveBeenCalledWith([LINEAR.id, GITHUB.id], expect.anything());
    expect(agentVaultHookDAL.deleteById).toHaveBeenCalledWith(HOOK_ID, expect.anything());
    expect(result.hook.usedBy).toEqual([GITHUB, LINEAR]);
    expect(licenseService.getPlan).not.toHaveBeenCalled();
  });

  test("answers with only the services the caller can see, and keeps them all for the audit log", async () => {
    const { service } = buildService({
      rules: [
        { action: "delete", subject: "agent-vault-hooks" },
        { action: "read", subject: "agent-vault-services", conditions: { serviceId: { $eq: GITHUB.id } } }
      ],
      projectServiceIds: [GITHUB.id, LINEAR.id]
    });

    const result = await service.deleteHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID });

    expect(result.hook.usedBy).toEqual([GITHUB]);
    expect(result.auditUsedBy).toEqual([GITHUB, LINEAR]);
  });

  test("takes the project's service-names lock, then locks the services using it before the hook, then reads them again under the hook's lock", async () => {
    const { service, agentVaultHookDAL, tx } = buildService();

    await service.deleteHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID });

    expect(tx.raw.mock.invocationCallOrder[0]).toBeLessThan(
      agentVaultHookDAL.lockServicesUsingHook.mock.invocationCallOrder[0]
    );

    const servicesLocked = agentVaultHookDAL.lockServicesUsingHook.mock.invocationCallOrder;
    const hookLocked = agentVaultHookDAL.lockByIdInProject.mock.invocationCallOrder[0];
    expect(servicesLocked[0]).toBeLessThan(hookLocked);
    expect(servicesLocked[1]).toBeGreaterThan(hookLocked);
  });

  test("a hook that isn't the project's is a 404", async () => {
    const { service, agentVaultHookDAL } = buildService({ stored: null });

    await expect(service.deleteHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID })).rejects.toBeInstanceOf(
      NotFoundError
    );
    expect(agentVaultHookDAL.deleteById).not.toHaveBeenCalled();
  });
});

describe("reads", () => {
  test("a member reads hooks with the services using them, without the plan, and can't delete them", async () => {
    const { service, licenseService } = buildService({ rules: memberRules, hooksOnPlan: false });

    const list = await service.listHooks({ projectId: PROJECT_ID, ctx, limit: 20, offset: 0 });
    expect(list.hooks[0]).toMatchObject({ id: HOOK_ID, url: HOOK_URL, usedBy: [LINEAR, GITHUB] });
    expect((await service.getHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID })).hook.id).toBe(HOOK_ID);
    expect(licenseService.getPlan).not.toHaveBeenCalled();

    await expect(service.deleteHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });

  test("usedBy lists only the services the caller can see, and every service for one who sees all", async () => {
    const member = buildService({ rules: memberRules });
    await member.service.listHooks({ projectId: PROJECT_ID, ctx, limit: 20, offset: 0 });
    expect(member.agentVaultHookDAL.findUsedBy).toHaveBeenCalledWith([HOOK_ID], ["service-in-granted"], undefined);

    // A role that reads a service directly, through no bundle, sees it too.
    const reader = buildService({
      rules: [
        { action: "read", subject: "agent-vault-hooks" },
        { action: "read", subject: "agent-vault-services", conditions: { serviceId: { $in: ["service-read"] } } }
      ]
    });
    await reader.service.listHooks({ projectId: PROJECT_ID, ctx, limit: 20, offset: 0 });
    expect(reader.agentVaultHookDAL.findUsedBy).toHaveBeenCalledWith([HOOK_ID], ["service-read"], undefined);

    const admin = buildService();
    await admin.service.getHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID });
    expect(admin.agentVaultHookDAL.findUsedBy).toHaveBeenCalledWith([HOOK_ID], null, undefined);
  });

  test("a hook that isn't the project's is a 404 that echoes the id", async () => {
    const { service } = buildService({ stored: null });

    await expect(service.getHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID })).rejects.toThrow(
      `Hook with ID '${HOOK_ID}' not found`
    );
  });
});

describe("a hook the caller can't see", () => {
  const RANDOM_ID = "00000000-0000-4000-8000-0000000000bb";
  const noHookRules: TRule[] = [{ action: "read", subject: "agent-vault-proxies" }];
  const byId = (service: ReturnType<typeof buildService>["service"], hookId: string) => [
    service.getHook({ projectId: PROJECT_ID, ctx, hookId }),
    service.updateHook({ projectId: PROJECT_ID, ctx, hookId, name: "renamed" }),
    service.deleteHook({ projectId: PROJECT_ID, ctx, hookId })
  ];

  test("answers 404 by id, whether or not it exists, so a 403 never confirms an id", async () => {
    const existing = buildService({ rules: noHookRules });
    const missing = buildService({ rules: noHookRules, stored: null });
    for (const call of [...byId(existing.service, HOOK_ID), ...byId(missing.service, RANDOM_ID)]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(call).rejects.toBeInstanceOf(NotFoundError);
    }
  });

  test("answers 403 when the caller can see hooks but not change them", async () => {
    const { service } = buildService({ rules: [{ action: "read", subject: "agent-vault-hooks" }] });
    await expect(
      service.updateHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID, name: "renamed" })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(service.deleteHook({ projectId: PROJECT_ID, ctx, hookId: HOOK_ID })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });
});
