import { afterEach, describe, expect, test, vi } from "vitest";

import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionSecretEventActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { inMemoryKeyStore } from "@app/keystore/memory";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, RateLimitError } from "@app/lib/errors";

import { projectEventsSSEServiceFactory } from "./project-events-sse-service";
import { ProjectEvents } from "./project-events-types";

const PROJECT_ID = "project-1";

const actor = {
  principal: { type: ActorType.USER, id: "user-1" },
  org: { id: "org-1" }
} as unknown as TActorContext;

const subscribeToCreation: TPermissionRule<ProjectPermissionSet>[] = [
  {
    action: [ProjectPermissionSecretEventActions.SubscribeToCreationEvents],
    subject: ProjectPermissionSub.SecretEventSubscriptions
  }
];

// By default the plan refuses event subscriptions, so a subscribe that passes the permission checks stops there,
// before any stream opens.
const buildService = ({
  rules,
  planAllowsSubscriptions = false,
  keyStore = inMemoryKeyStore()
}: {
  rules: TPermissionRule<ProjectPermissionSet>[];
  planAllowsSubscriptions?: boolean;
  keyStore?: TKeyStoreFactory;
}) => {
  const secretsPermissionService = {
    getProjectPermissionWithFolderGrants: vi.fn(async () => Permission.fromRules({ rules }))
  };
  const service = projectEventsSSEServiceFactory({
    projectEventsService: { subscribe: vi.fn(() => vi.fn()) },
    secretsPermissionService,
    actorContextService: {},
    licenseService: { getPlan: vi.fn(async () => ({ has: () => planAllowsSubscriptions })) },
    keyStore,
    projectEnvDAL: { find: vi.fn(async () => []) }
  } as unknown as Parameters<typeof projectEventsSSEServiceFactory>[0]);
  return { service, secretsPermissionService };
};

const subscribe = (service: ReturnType<typeof buildService>["service"]) =>
  service.subscribe({
    projectId: PROJECT_ID,
    actor,
    register: [{ event: ProjectEvents.SecretCreate, conditions: { environmentSlug: "dev", secretPath: "/" } }]
  });

describe("projectEventsSSEService.subscribe", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  test("should check the subscription against the project permission with the actor's folder grants", async () => {
    // Setup
    const { service, secretsPermissionService } = buildService({ rules: subscribeToCreation });
    close = service.close;

    // Action and assert
    await expect(subscribe(service)).rejects.toThrow(BadRequestError);
    expect(secretsPermissionService.getProjectPermissionWithFolderGrants).toHaveBeenCalledWith({
      actor,
      projectId: PROJECT_ID
    });
  });

  test("should refuse a subscription the permission lacks", async () => {
    // Setup
    const { service } = buildService({ rules: [] });
    close = service.close;

    // Action and assert
    await expect(subscribe(service)).rejects.toThrow(PermissionDeniedError);
  });
});

describe("projectEventsSSEService.subscribe connection cap", () => {
  const slotsKey = KeyStorePrefixes.ProjectSSEConnectionSlots(PROJECT_ID);
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  // Fills all but `free` of the project's 100 connection slots, as other pods' subscribers would.
  const fillSlots = async (keyStore: TKeyStoreFactory, free: number) => {
    for (let i = 0; i < 100 - free; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await keyStore.claimSortedSetSlot(slotsKey, `other-${i}`, 100, 180);
    }
  };

  test("should take the project's last free connection slot", async () => {
    // Setup
    const keyStore = inMemoryKeyStore();
    await fillSlots(keyStore, 1);
    const { service } = buildService({ rules: subscribeToCreation, planAllowsSubscriptions: true, keyStore });
    close = service.close;

    // Action
    const client = await subscribe(service);

    // Assert
    expect(client.projectId).toBe(PROJECT_ID);
    expect(await keyStore.sortedSetMembersPrimary(slotsKey)).toContain(client.id);
  });

  test("should refuse a subscription when every connection slot is taken", async () => {
    // Setup
    const keyStore = inMemoryKeyStore();
    await fillSlots(keyStore, 0);
    const acquireLock = vi.spyOn(keyStore, "acquireLock");
    const { service } = buildService({ rules: subscribeToCreation, planAllowsSubscriptions: true, keyStore });
    close = service.close;

    // Action and assert
    await expect(subscribe(service)).rejects.toThrow(RateLimitError);
    expect(await keyStore.sortedSetMembersPrimary(slotsKey)).toHaveLength(100);
    expect(acquireLock).not.toHaveBeenCalled();
  });

  test("should free the connection slot when the subscriber disconnects", async () => {
    // Setup
    const keyStore = inMemoryKeyStore();
    await fillSlots(keyStore, 1);
    const { service } = buildService({ rules: subscribeToCreation, planAllowsSubscriptions: true, keyStore });
    close = service.close;
    const client = await subscribe(service);

    // Action
    client.close();

    // Assert
    await vi.waitFor(async () => {
      expect(await keyStore.sortedSetMembersPrimary(slotsKey)).not.toContain(client.id);
    });
    await expect(subscribe(service)).resolves.toMatchObject({ projectId: PROJECT_ID });
  });
});
