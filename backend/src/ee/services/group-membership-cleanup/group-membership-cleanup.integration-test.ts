import { randomUUID } from "node:crypto";

import { AccessScope, ProjectMembershipRole, ProjectVersion, SecretKeyEncoding, TableName } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration, TIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { AlertingModule } from "@app/domains/platform/alerting/ce/module";
import { EventsModule, TEventConsumer } from "@app/domains/platform/events/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { resetLegacyKeyMaterial, setLegacyKeyMaterial } from "@app/lib/crypto/legacy-key/legacy-key";
import { logger } from "@app/lib/logger";
import { orgDALFactory } from "@app/services/org/org-dal";
import { projectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { projectKeyDALFactory } from "@app/services/project-key/project-key-dal";
import { projectDALFactory } from "@app/services/project/project-dal";
import { userDALFactory } from "@app/services/user/user-dal";

import {
  GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER,
  GROUP_EXIT_PROJECT_KEY_CLEANUP_CONSUMER,
  groupExitPrivilegeCleanupConsumerFactory,
  groupExitProjectKeyCleanupConsumerFactory
} from "./group-exit-cleanup-consumers";
import { groupExitSweepQueueFactory } from "./group-exit-sweep-queue";
import {
  GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER,
  groupJoinProjectKeyShareConsumerFactory
} from "./group-join-project-key-consumer";
import { groupMembershipCleanupDALFactory } from "./group-membership-cleanup-dal";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const ENCRYPTION_KEY = "4bnfe4e407b8921c104518903515b218";

type TBuildOptions = {
  orgDAL?: ReturnType<typeof orgDALFactory>;
  queueService?: TDomainQueue;
  cronJob?: TDomainCron;
  isGeneralWorkerRunModeEnabled?: boolean;
};

const buildCleanup = (h: TIntegration, options: TBuildOptions = {}) => {
  const events = new EventsModule({
    db: h.db,
    queueService: options.queueService ?? ({} as never),
    cronJob: options.cronJob ?? ({} as never),
    isSecondaryInstance: false,
    isGeneralWorkerRunModeEnabled: options.isGeneralWorkerRunModeEnabled ?? false,
    isTelemetryEnabled: false
  });
  const { membershipService, groupMemberService } = accessControlServices(h.db, events.eventEmitterService);
  const orgDAL = options.orgDAL ?? orgDALFactory(h.db);
  const groupMembershipCleanupDAL = groupMembershipCleanupDALFactory(h.db);
  const lockDeps = { orgDAL, membershipService };
  const consumers: TEventConsumer[] = [
    groupExitPrivilegeCleanupConsumerFactory(lockDeps) as TEventConsumer,
    groupExitProjectKeyCleanupConsumerFactory({ ...lockDeps, groupMembershipCleanupDAL }) as TEventConsumer,
    groupJoinProjectKeyShareConsumerFactory({
      ...lockDeps,
      groupMembershipCleanupDAL,
      userDAL: userDALFactory(h.db),
      projectDAL: projectDALFactory(h.db),
      projectKeyDAL: projectKeyDALFactory(h.db),
      projectBotDAL: projectBotDALFactory(h.db)
    }) as TEventConsumer
  ];
  consumers.forEach((consumer) => events.registerConsumer(consumer));
  const alerting = new AlertingModule({
    db: h.db,
    keyStore: new InMemoryKeyStore(),
    queue: {} as never,
    cronJob: {} as never,
    mailer: {} as never,
    config: {
      siteUrl: undefined,
      isCloud: false,
      isDevelopmentMode: false,
      isSecondaryInstance: false,
      allowHttpWebhooks: false,
      allowInternalIpWebhooks: false
    },
    eventEmitterService: events.eventEmitterService,
    kmsDataKeyService: {} as never,
    orgPermissionService: {} as never,
    workflowIntegrationService: {} as never,
    slackIntegrationService: {} as never,
    chatDeliveryService: {} as never,
    userService: {} as never,
    membershipService,
    groupMemberService,
    projectsService: {} as never,
    emailDomainService: {} as never,
    licenseService: {} as never
  });
  const sweep = groupExitSweepQueueFactory({
    ...lockDeps,
    cronJob: { register: () => {} } as never,
    groupMembershipCleanupDAL,
    alertRecipientService: alerting.alertRecipientService,
    eventEmitter: {
      emit: (batch: Parameters<typeof events.eventEmitterService.emit>[0]) => events.eventEmitterService.emit(batch)
    } as never
  });
  const drain = async (...names: string[]) => {
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      await events.eventDeliveryService.drain(name);
    }
  };
  return { events, membershipService, groupMemberService, groupMembershipCleanupDAL, sweep, drain };
};

const arrangeOrg = async (h: TIntegration, { version }: { version?: ProjectVersion } = {}) => {
  const org = await h.factories.organization();
  const leaver = await h.factories.user();
  await h.factories.orgMembership({ orgId: org.id, userId: leaver.id });
  const [identity] = await h
    .db(TableName.Identity)
    .insert({ orgId: org.id, name: `machine-${randomUUID()}` })
    .returning("*");
  await h.db(TableName.Membership).insert({
    scope: AccessScope.Organization,
    scopeOrgId: org.id,
    actorIdentityId: identity.id,
    isActive: true
  });
  const { project: groupProject } = await h.factories.project({ orgId: org.id, environments: [], version });
  const { project: directProject } = await h.factories.project({ orgId: org.id, environments: [], version });
  await h.factories.projectMembership({ orgId: org.id, projectId: directProject.id, userId: leaver.id });
  const [group] = await h
    .db(TableName.Groups)
    .insert({ orgId: org.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
    .returning("*");
  const [groupProjectMembership] = await h
    .db(TableName.Membership)
    .insert({
      scope: AccessScope.Project,
      scopeOrgId: org.id,
      scopeProjectId: groupProject.id,
      actorGroupId: group.id,
      isActive: true
    })
    .returning("*");
  await h.db(TableName.MembershipRole).insert({
    membershipId: groupProjectMembership.id,
    role: ProjectMembershipRole.Member
  });
  await h.db(TableName.UserGroupMembership).insert({ userId: leaver.id, groupId: group.id, isPending: false });
  await h.db(TableName.IdentityGroupMembership).insert({ identityId: identity.id, groupId: group.id });
  return {
    org,
    leaver,
    identity,
    group,
    groupRef: { id: group.id, orgId: org.id, rootOrgId: org.id },
    groupProject,
    directProject
  };
};

const insertPrivilege = async (
  h: TIntegration,
  { projectId, userId, identityId }: { projectId: string; userId?: string; identityId?: string }
) => {
  const [row] = await h
    .db(TableName.AdditionalPrivilege)
    .insert({
      name: `privilege-${randomUUID()}`,
      projectId,
      actorUserId: userId,
      actorIdentityId: identityId,
      permissions: JSON.stringify([])
    })
    .returning("id");
  return row.id as string;
};

const insertKey = async (h: TIntegration, { projectId, userId }: { projectId: string; userId: string }) => {
  await h.db(TableName.ProjectKeys).insert({
    projectId,
    receiverId: userId,
    senderId: userId,
    encryptedKey: "ciphertext",
    nonce: "nonce"
  });
};

const privilegeExists = async (h: TIntegration, id: string) =>
  Boolean(await h.db(TableName.AdditionalPrivilege).where({ id }).first());

const keyProjectIds = async (h: TIntegration, userId: string) =>
  (await h.db(TableName.ProjectKeys).where({ receiverId: userId }).select("projectId")).map((row) => row.projectId);

const outboxRows = (h: TIntegration, consumer: string, orgId: string) =>
  h
    .db(TableName.EventOutbox)
    .where({ consumer })
    .whereRaw(`"payload"::text like ?`, [`%${orgId}%`])
    .select("status", "attempts");

describe("Group exit cleanup consumers on Postgres", () => {
  const h = setupIntegration();

  const arrange = async () => {
    const built = buildCleanup(h);
    const arranged = await arrangeOrg(h);
    const { leaver, identity, groupProject, directProject } = arranged;
    const privileges = {
      viaGroup: await insertPrivilege(h, { projectId: groupProject.id, userId: leaver.id }),
      identityViaGroup: await insertPrivilege(h, { projectId: groupProject.id, identityId: identity.id }),
      direct: await insertPrivilege(h, { projectId: directProject.id, userId: leaver.id })
    };
    await insertKey(h, { projectId: groupProject.id, userId: leaver.id });
    await insertKey(h, { projectId: directProject.id, userId: leaver.id });
    const removeFromGroup = () =>
      h.db.transaction((trx) =>
        built.groupMemberService.within(sealKnexTransaction(trx)).removeMembers({
          groupId: arranged.group.id,
          actors: [Actor.user(leaver.id), Actor.identity(identity.id)]
        })
      );
    return { ...built, ...arranged, privileges, removeFromGroup };
  };

  test("should leave privileges and keys in place at removal and reap the unreachable ones once the consumers run", async () => {
    // Setup
    const { removeFromGroup, drain, privileges, leaver, groupProject, directProject } = await arrange();

    // Action
    await removeFromGroup();
    const beforeConsume = {
      viaGroup: await privilegeExists(h, privileges.viaGroup),
      keys: await keyProjectIds(h, leaver.id)
    };
    await drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, GROUP_EXIT_PROJECT_KEY_CLEANUP_CONSUMER);

    // Assert
    expect(beforeConsume.viaGroup).toBe(true);
    expect(beforeConsume.keys.sort()).toEqual([groupProject.id, directProject.id].sort());
    expect(await privilegeExists(h, privileges.viaGroup)).toBe(false);
    expect(await privilegeExists(h, privileges.identityViaGroup)).toBe(false);
    expect(await privilegeExists(h, privileges.direct)).toBe(true);
    expect(await keyProjectIds(h, leaver.id)).toEqual([directProject.id]);
  });

  test("should retry a cleanup that failed and finish it on the next attempt", async () => {
    // Setup
    const realOrgDAL = orgDALFactory(h.db);
    let failuresLeft = 1;
    const flakyOrgDAL = {
      ...realOrgDAL,
      findById: async (...args: Parameters<typeof realOrgDAL.findById>) => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("primary unavailable");
        }
        return realOrgDAL.findById(...args);
      }
    };
    const built = buildCleanup(h, { orgDAL: flakyOrgDAL });
    const { org, leaver, group, groupProject } = await arrangeOrg(h);
    const privilegeId = await insertPrivilege(h, { projectId: groupProject.id, userId: leaver.id });
    await h.db.transaction((trx) =>
      built.groupMemberService
        .within(sealKnexTransaction(trx))
        .removeMembers({ groupId: group.id, actors: [Actor.user(leaver.id)] })
    );

    // Action
    await built.drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER);
    const afterFailure = await outboxRows(h, GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, org.id);
    const keptAfterFailure = await privilegeExists(h, privilegeId);
    await h
      .db(TableName.EventOutbox)
      .where({ consumer: GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER })
      .whereRaw(`"payload"::text like ?`, [`%${org.id}%`])
      .update({ nextRetryAt: new Date(0) });
    await built.drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER);

    // Assert
    expect(afterFailure).toEqual([{ status: "retry", attempts: 1 }]);
    expect(keptAfterFailure).toBe(true);
    expect(await privilegeExists(h, privilegeId)).toBe(false);
    expect(await outboxRows(h, GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, org.id)).toEqual([
      { status: "delivered", attempts: 1 }
    ]);
  });

  test("should still reap the member's privileges when the group is deleted before the consumers run", async () => {
    // Setup
    const { removeFromGroup, drain, privileges, group, leaver, directProject } = await arrange();
    await removeFromGroup();

    // Action
    await h.db(TableName.Groups).where({ id: group.id }).delete();
    await drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, GROUP_EXIT_PROJECT_KEY_CLEANUP_CONSUMER);

    // Assert
    expect(await privilegeExists(h, privileges.viaGroup)).toBe(false);
    expect(await privilegeExists(h, privileges.identityViaGroup)).toBe(false);
    expect(await keyProjectIds(h, leaver.id)).toEqual([directProject.id]);
  });

  test("should keep the privileges and key of a member added back before the consumers run", async () => {
    // Setup
    const { removeFromGroup, drain, privileges, groupMemberService, groupRef, leaver, identity, groupProject } =
      await arrange();
    await removeFromGroup();

    // Action
    await h.db.transaction((trx) =>
      groupMemberService.within(sealKnexTransaction(trx)).addMembers({
        group: groupRef,
        members: [
          { actor: Actor.user(leaver.id), isPending: false },
          { actor: Actor.identity(identity.id), isPending: false }
        ]
      })
    );
    await drain(
      GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER,
      GROUP_EXIT_PROJECT_KEY_CLEANUP_CONSUMER,
      GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER
    );

    // Assert
    expect(await privilegeExists(h, privileges.viaGroup)).toBe(true);
    expect(await privilegeExists(h, privileges.identityViaGroup)).toBe(true);
    expect(await keyProjectIds(h, leaver.id)).toContain(groupProject.id);
  });

  // The consumer re-checks reach on every attempt, so a member added back while a failed attempt waits to retry keeps
  // what the retry would otherwise have reaped.
  test("should keep the privileges of a member added back while a failed cleanup waits to retry", async () => {
    // Setup
    const realOrgDAL = orgDALFactory(h.db);
    let failuresLeft = 1;
    const flakyOrgDAL = {
      ...realOrgDAL,
      findById: async (...args: Parameters<typeof realOrgDAL.findById>) => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("primary unavailable");
        }
        return realOrgDAL.findById(...args);
      }
    };
    const built = buildCleanup(h, { orgDAL: flakyOrgDAL });
    const { org, leaver, group, groupRef, groupProject } = await arrangeOrg(h);
    const privilegeId = await insertPrivilege(h, { projectId: groupProject.id, userId: leaver.id });
    const membership = (work: (tx: ReturnType<typeof sealKnexTransaction>) => Promise<unknown>) =>
      h.db.transaction((trx) => work(sealKnexTransaction(trx)));
    await membership((tx) =>
      built.groupMemberService.within(tx).removeMembers({ groupId: group.id, actors: [Actor.user(leaver.id)] })
    );
    await built.drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER);
    const afterFailure = await outboxRows(h, GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, org.id);

    // Action
    await membership((tx) =>
      built.groupMemberService
        .within(tx)
        .addMembers({ group: groupRef, members: [{ actor: Actor.user(leaver.id), isPending: false }] })
    );
    await h
      .db(TableName.EventOutbox)
      .where({ consumer: GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER })
      .whereRaw(`"payload"::text like ?`, [`%${org.id}%`])
      .update({ nextRetryAt: new Date(0) });
    await built.drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER);

    // Assert
    expect(afterFailure).toEqual([{ status: "retry", attempts: 1 }]);
    expect(await privilegeExists(h, privilegeId)).toBe(true);
    expect(await outboxRows(h, GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, org.id)).toEqual([
      { status: "delivered", attempts: 1 }
    ]);
  });

  test("should have the sweeper re-emit an exit the outbox never delivered, and find nothing once the consumers ran", async () => {
    // Setup
    const { sweep, drain, groupMembershipCleanupDAL } = buildCleanup(h);
    const { org, leaver, group, groupProject } = await arrangeOrg(h);
    const privilegeId = await insertPrivilege(h, { projectId: groupProject.id, userId: leaver.id });
    await h.db(TableName.UserGroupMembership).where({ groupId: group.id, userId: leaver.id }).delete();
    const orphansInOrg = async () =>
      (await groupMembershipCleanupDAL.findOrphanedGroupExitActors({ limit: 5000, statementTimeoutMs: 60_000 })).filter(
        (orphan) => orphan.orgId === org.id
      );
    const before = await orphansInOrg();

    // Action
    await sweep.runSweep();
    await drain(GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER);
    const emittedByFirstSweep = (await outboxRows(h, GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, org.id)).length;
    await sweep.runSweep();

    // Assert
    expect(before).toEqual([{ orgId: org.id, actorUserId: leaver.id, actorIdentityId: null }]);
    expect(await privilegeExists(h, privilegeId)).toBe(false);
    expect(await orphansInOrg()).toEqual([]);
    expect(emittedByFirstSweep).toBe(1);
    expect(await outboxRows(h, GROUP_EXIT_PRIVILEGE_CLEANUP_CONSUMER, org.id)).toHaveLength(emittedByFirstSweep);
  });
});

describe("Group join project key share consumer on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
    setLegacyKeyMaterial({ current: { ENCRYPTION_KEY } });
  });

  afterAll(() => {
    resetLegacyKeyMaterial();
    delete process.env.FIPS_ENABLED;
  });

  // A legacy E2EE project as v2 creation leaves it: the ghost user owns the project key, encrypted to the bot.
  const arrangeLegacyProject = async (projectId: string, orgId: string) => {
    const asymmetric = crypto.encryption().asymmetric();
    const ghostKeys = await asymmetric.generateKeyPair();
    const botKeys = await asymmetric.generateKeyPair();
    const projectKey = randomUUID();
    const ghost = await h.factories.user({ isGhost: true });
    await h.db(TableName.UserEncryptionKey).insert({ userId: ghost.id, publicKey: ghostKeys.publicKey });
    await h.factories.projectMembership({ orgId, projectId, userId: ghost.id });
    const ghostKey = asymmetric.encrypt(projectKey, botKeys.publicKey, ghostKeys.privateKey);
    await h.db(TableName.ProjectKeys).insert({
      projectId,
      receiverId: ghost.id,
      senderId: ghost.id,
      encryptedKey: ghostKey.ciphertext,
      nonce: ghostKey.nonce
    });
    const encryptedBotKey = crypto.encryption().symmetric().encryptWithRootEncryptionKey(botKeys.privateKey);
    await h.db(TableName.ProjectBot).insert({
      name: "bot",
      projectId,
      isActive: true,
      publicKey: botKeys.publicKey,
      encryptedPrivateKey: encryptedBotKey.ciphertext,
      iv: encryptedBotKey.iv,
      tag: encryptedBotKey.tag,
      algorithm: "aes-256-gcm",
      keyEncoding: encryptedBotKey.encoding as SecretKeyEncoding,
      senderId: ghost.id
    });
    return { projectKey, botPublicKey: botKeys.publicKey };
  };

  const memberWithKeys = async (orgId: string) => {
    const keys = await crypto.encryption().asymmetric().generateKeyPair();
    const user = await h.factories.user();
    await h.factories.orgMembership({ orgId, userId: user.id });
    await h.db(TableName.UserEncryptionKey).insert({ userId: user.id, publicKey: keys.publicKey });
    return { user, privateKey: keys.privateKey };
  };

  test("should share the project key with a member who joined through a group, once, and skip one without a key pair", async () => {
    // Setup
    const { groupMemberService, drain } = buildCleanup(h);
    const { org, groupRef, groupProject } = await arrangeOrg(h, { version: ProjectVersion.V2 });
    const { projectKey, botPublicKey } = await arrangeLegacyProject(groupProject.id, org.id);
    const withKeys = await memberWithKeys(org.id);
    const ssoOnly = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: ssoOnly.id });
    const join = (userIds: string[]) =>
      h.db.transaction((trx) =>
        groupMemberService.within(sealKnexTransaction(trx)).addMembers({
          group: groupRef,
          members: userIds.map((id) => ({ actor: Actor.user(id), isPending: false }))
        })
      );

    // Action
    await join([withKeys.user.id, ssoOnly.id]);
    const beforeConsume = await keyProjectIds(h, withKeys.user.id);
    await drain(GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER);
    await h
      .db(TableName.EventOutbox)
      .where({ consumer: GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER })
      .whereRaw(`"payload"::text like ?`, [`%${org.id}%`])
      .update({ status: "retry", attempts: 0, nextRetryAt: new Date(0) });
    await drain(GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER);

    // Assert
    expect(beforeConsume).toEqual([]);
    const keys = await h.db(TableName.ProjectKeys).where({ receiverId: withKeys.user.id, projectId: groupProject.id });
    expect(keys).toHaveLength(1);
    expect(
      crypto.encryption().asymmetric().decrypt({
        ciphertext: keys[0].encryptedKey,
        nonce: keys[0].nonce,
        publicKey: botPublicKey,
        privateKey: withKeys.privateKey
      })
    ).toBe(projectKey);
    expect(await keyProjectIds(h, ssoOnly.id)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      `Skipping legacy project key share for a user without a public key [userId=${ssoOnly.id}] [projectId=${groupProject.id}] [groupId=${groupRef.id}]`
    );
  });

  test("should fail the event without a key when the project has no owner key or bot, as legacy refused the add", async () => {
    // Setup
    const { groupMemberService, drain } = buildCleanup(h);
    const { org, groupRef } = await arrangeOrg(h, { version: ProjectVersion.V2 });
    const withKeys = await memberWithKeys(org.id);

    // Action
    await h.db.transaction((trx) =>
      groupMemberService
        .within(sealKnexTransaction(trx))
        .addMembers({ group: groupRef, members: [{ actor: Actor.user(withKeys.user.id), isPending: false }] })
    );
    await drain(GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER);

    // Assert
    expect(await keyProjectIds(h, withKeys.user.id)).toEqual([]);
    expect(await outboxRows(h, GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER, org.id)).toEqual([
      { status: "failed", attempts: 1 }
    ]);
  });
});

// The relay runs on its own timer here, as on a server: a removal is cleaned up when the next relay tick queues a flush
// and the flush worker drains the consumer.
describe("Group exit cleanup delivery delay on Postgres", () => {
  const h = setupIntegration({ freshDatabase: true });

  const RELAY_DELAY_TEST_TIMEOUT_MS = 90_000;
  // One relay interval (10s) plus its start jitter (5s), doubled for a loaded CI runner.
  const MAX_EXPECTED_DELAY_MS = 30_000;
  const POLL_INTERVAL_MS = 50;

  test(
    "should reap a removed member's privilege with nothing but the relay timer and the flush worker",
    async () => {
      // Setup
      const handlers = new Map<string, (job: { data: unknown }) => Promise<unknown>>();
      const inFlight = new Set<Promise<unknown>>();
      const queueService = {
        start: (name: string, handler: (job: { data: unknown }) => Promise<unknown>) => handlers.set(name, handler),
        queue: async (name: string, _job: string, data: unknown) => {
          setImmediate(() => {
            const run = handlers.get(name)?.({ data });
            if (!run) return;
            inFlight.add(run);
            run.then(
              () => inFlight.delete(run),
              () => inFlight.delete(run)
            );
          });
        },
        upsertJobScheduler: async () => {}
      } as unknown as TDomainQueue;
      const built = buildCleanup(h, {
        queueService,
        cronJob: { register: () => {} } as unknown as TDomainCron,
        isGeneralWorkerRunModeEnabled: true
      });
      built.events.start();
      const removeAndTime = async () => {
        const { leaver, group, groupProject } = await arrangeOrg(h);
        const privilegeId = await insertPrivilege(h, { projectId: groupProject.id, userId: leaver.id });
        const removedAt = Date.now();
        await h.db.transaction((trx) =>
          built.groupMemberService
            .within(sealKnexTransaction(trx))
            .removeMembers({ groupId: group.id, actors: [Actor.user(leaver.id)] })
        );
        const waitUntilReaped = async (): Promise<void> => {
          if (!(await privilegeExists(h, privilegeId))) return;
          await new Promise((resolve) => {
            setTimeout(resolve, POLL_INTERVAL_MS);
          });
          return waitUntilReaped();
        };
        await waitUntilReaped();
        return Date.now() - removedAt;
      };

      try {
        // Action
        const afterStart = await removeAndTime();
        const rightAfterTick = await removeAndTime();

        // Assert
        // eslint-disable-next-line no-console
        console.info(
          `group exit cleanup delay: ${afterStart}ms for a removal at relay start, ${rightAfterTick}ms for one right after a relay tick`
        );
        expect(afterStart).toBeLessThan(MAX_EXPECTED_DELAY_MS);
        expect(rightAfterTick).toBeLessThan(MAX_EXPECTED_DELAY_MS);
      } finally {
        await built.events.stop();
        // stop() waits only for the relay tick. The flushes it queued start on setImmediate and must finish before
        // teardown closes the pool, or the one still waiting for a connection rejects with "aborted".
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        await Promise.allSettled([...inFlight]);
      }
    },
    RELAY_DELAY_TEST_TIMEOUT_MS
  );
});
