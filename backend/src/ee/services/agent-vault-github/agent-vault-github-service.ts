import { randomUUID } from "node:crypto";

import { Knex } from "knex";
import { z } from "zod";

import {
  ResourceType,
  TableName,
  TAgentVaultGithubLeases,
  TAgentVaultServices,
  TAgentVaultSessions,
  TMemberships
} from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AppConnectionProvider,
  getGitHubDelegationInstallation,
  GitHubDelegationCredentialSchema,
  GitHubDelegationPermissionsSchema,
  GitHubRepositoryIdSchema,
  revokeGitHubDelegationToken,
  TConnectionAccessService,
  TGitHubAppCredentialsSource,
  TGitHubConnection,
  TGitHubDelegationCredential
} from "@app/domains/platform/app-connections/ce/module";
import {
  EventResultStatus,
  parseEventPayload,
  runEventsConcurrentlyByKey,
  TEventConsumer
} from "@app/domains/platform/events/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { agentVaultGrantScope } from "../agent-vault-grant/agent-vault-grant-fns";
import { AgentVaultCredentialType } from "../agent-vault/agent-vault-enums";
import {
  assertGitHubServiceDestination,
  boundedGitHubSessionDeadline,
  keepsGitHubScope,
  keepsGitHubHttpPolicy,
  sameGitHubCredential
} from "./agent-vault-github-policy";

const httpPolicySchema = z.object({
  allowedMethods: z.array(z.string()).nullable(),
  allowedPathPrefixes: z.array(z.string()).nullable()
});

export const githubSessionSchema = z.object({
  grantId: z.string().uuid(),
  bundleId: z.string().uuid(),
  issuedAt: z.string().datetime(),
  credential: GitHubDelegationCredentialSchema,
  // The provider returns repository names after the session transaction has committed.
  scope: z
    .object({
      accountId: GitHubRepositoryIdSchema,
      repositories: z
        .array(z.object({ id: GitHubRepositoryIdSchema, fullName: z.string() }))
        .min(1)
        .max(500),
      permissions: GitHubDelegationPermissionsSchema
    })
    .optional(),
  services: z.array(z.object({ id: z.string().uuid(), host: z.string(), httpPolicy: httpPolicySchema })).min(1)
});

type TGitHubSession = z.infer<typeof githubSessionSchema>;
type TAgentVaultGitHubDeps = {
  gitHubAppCredentials: TGitHubAppCredentialsSource;
  db: Knex;
  eventEmitter: TEventEmitter;
  kmsDataKeyService: TKmsDataKeyService;
  queueService: TQueueServiceFactory;
  connectionAccessService: Pick<TConnectionAccessService, "connectForProject" | "findById" | "reveal">;
};

const GITHUB_REVOCATION_EVENT = "agent-vault.github-token.revoked";
const githubRevocationEventSchema = z.object({ sessionId: z.string().uuid() });
const ORPHAN_LEASE_BATCH_SIZE = 1000;

export const agentVaultGitHubServiceFactory = (deps: TAgentVaultGitHubDeps) => {
  const { db, queueService, kmsDataKeyService } = deps;
  const sessions = (tx = db) => tx<TAgentVaultSessions>(TableName.AgentVaultSession);
  const ownedSessions = (tx = db) => sessions(tx).whereRaw('("userId" IS NOT NULL OR "identityId" IS NOT NULL)');
  const activeSessions = (tx: Knex) => ownedSessions(tx).whereNull("revokedAt").where("expiresAt", ">", new Date());
  const leases = (tx = db) => tx<TAgentVaultGithubLeases>(TableName.AgentVaultGitHubLease);
  const grants = (tx = db) => tx<TMemberships>(TableName.Membership);

  const connect = async (connectionId: string, projectId: string, actor: TActorContext) => {
    const connection = await deps.connectionAccessService.connectForProject<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      { connectionId, projectId },
      actor
    );
    return getGitHubDelegationInstallation(connection, deps);
  };

  const getInstallation = async (connectionId: string, projectId: string, orgId: string) => {
    const options = { readFrom: ReadFrom.Primary } as const;
    const summary = await deps.connectionAccessService.findById(connectionId, options);
    const unavailable = () => new BadRequestError({ message: "GitHub App Connection is unavailable in this project." });
    if (
      summary?.orgId !== orgId ||
      summary.app !== AppConnectionProvider.GitHub ||
      (summary.projectId && summary.projectId !== projectId)
    )
      throw unavailable();
    const connection = await deps.connectionAccessService.reveal<TGitHubConnection>(connectionId, options);
    if (
      !connection ||
      connection.orgId !== orgId ||
      connection.app !== AppConnectionProvider.GitHub ||
      (connection.projectId && connection.projectId !== projectId)
    )
      throw unavailable();
    return getGitHubDelegationInstallation(connection, deps);
  };

  const validateServiceCredential = async (
    credential: TGitHubDelegationCredential,
    projectId: string,
    actor: TActorContext
  ) => {
    const provider = await connect(credential.connectionId, projectId, actor);
    await provider.resolveScope(credential);
  };

  const describeInstallation = async (connectionId: string, projectId: string, actor: TActorContext) => {
    const provider = await connect(connectionId, projectId, actor);
    return {
      account: provider.account,
      permissions: provider.approvedPermissions,
      repositorySelection: provider.repositorySelection,
      repositories: await provider.listRepositories()
    };
  };

  const prepareSession = async ({
    services,
    bundleId,
    projectId,
    orgId,
    actor,
    requestedMs,
    tx
  }: {
    services: TAgentVaultServices[];
    bundleId?: string;
    projectId: string;
    orgId: string;
    actor: { userId: string | null; identityId: string | null };
    requestedMs: number | null;
    tx: Knex;
  }): Promise<{ githubDelegation: TGitHubSession; expiresAt: Date } | undefined> => {
    const githubServices = services.filter((row) => row.credentialType === AgentVaultCredentialType.GitHubApp);
    if (!githubServices.length) return undefined;
    if (!actor.identityId && !actor.userId)
      throw new ForbiddenRequestError({ message: "GitHub sessions require a user or machine identity." });
    if (!bundleId) throw new ForbiddenRequestError({ message: "GitHub sessions must use a granted access bundle." });
    const grant = await grants(tx)
      .where(agentVaultGrantScope(projectId, ResourceType.AgentVaultAccessBundle, bundleId))
      .where({ scopeOrgId: orgId, isActive: true })
      .where(actor.identityId ? { actorIdentityId: actor.identityId } : { actorUserId: actor.userId })
      .forUpdate()
      .first();
    if (!grant) throw new ForbiddenRequestError({ message: "The actor needs a direct GitHub access bundle grant." });
    const credential = GitHubDelegationCredentialSchema.parse(githubServices[0].credentialConfig);
    let maxSeconds = credential.maxSessionSeconds;
    const githubServiceDestinations = githubServices.map((service) => {
      assertGitHubServiceDestination(service.hostPattern, { hook: Boolean(service.hookId) });
      const profile = GitHubDelegationCredentialSchema.parse(service.credentialConfig);
      maxSeconds = Math.min(maxSeconds, profile.maxSessionSeconds);
      if (!sameGitHubCredential(credential, profile)) {
        throw new BadRequestError({
          message: "GitHub services in a session must share one connection and permission profile."
        });
      }
      return {
        id: service.id,
        host: service.hostPattern!,
        httpPolicy: {
          allowedMethods: service.allowedMethods ?? null,
          allowedPathPrefixes: service.allowedPathPrefixes ?? null
        }
      };
    });
    const issuedAt = new Date();
    return {
      githubDelegation: {
        grantId: grant.id,
        bundleId,
        issuedAt: issuedAt.toISOString(),
        credential: { ...credential, maxSessionSeconds: maxSeconds },
        services: githubServiceDestinations
      },
      expiresAt: boundedGitHubSessionDeadline(requestedMs, maxSeconds, issuedAt.getTime())
    };
  };

  const enqueueExpiry = async (sessionId: string, deadline: Date) =>
    queueService.queue(
      QueueName.AgentVaultGitHubRevocation,
      QueueJobs.AgentVaultGitHubRevocation,
      { sessionId },
      {
        deduplication: { id: `${sessionId}-expiry`, replace: true },
        delay: Math.max(0, deadline.getTime() - Date.now()),
        attempts: 120,
        backoff: { type: "fixed", delay: 30_000 },
        removeOnComplete: true
      }
    );

  const revokeLease = async (sessionId: string, isExpiry = false) => {
    const lease = await db.transaction(async (tx) => {
      const session = await ownedSessions(tx).where({ id: sessionId }).forUpdate().first("revokedAt", "expiresAt");
      if (session && !session.revokedAt && (!session.expiresAt || session.expiresAt.getTime() > Date.now())) {
        if (isExpiry) throw new Error("Agent Vault GitHub session is still within its deadline");
        return undefined;
      }
      const credential = await leases(tx).where({ sessionId }).first();
      const endedAt = session?.revokedAt ?? session?.expiresAt;
      if (!credential && endedAt && Date.now() - endedAt.getTime() < 120_000) {
        // An in-flight provider request can still return revocation material after a grant is removed.
        throw new Error("Agent Vault GitHub issuance may still be in progress");
      }
      return credential;
    });
    if (!lease?.encryptedToken) return;
    try {
      if (!lease.providerExpiresAt || lease.providerExpiresAt.getTime() > Date.now()) {
        const cipher = await kmsDataKeyService.createCipherPairWithDataKey({
          type: KmsDataKey.Organization,
          orgId: lease.orgId
        });
        const token = cipher.decryptor({ cipherTextBlob: lease.encryptedToken }).toString("utf8");
        await revokeGitHubDelegationToken(token);
      }
      await leases()
        .where({ sessionId })
        .update({ encryptedToken: null, revokedAt: new Date(), lastRevokeFailureAt: null });
    } catch {
      await leases().where({ sessionId }).update({ lastRevokeFailureAt: new Date() });
      throw new Error("Agent Vault GitHub token revocation must be retried");
    }
  };

  const recordRevocations = (sessionIds: string[], tx?: Knex) =>
    deps.eventEmitter.emit(
      sessionIds.map((sessionId) => ({ id: randomUUID(), type: GITHUB_REVOCATION_EVENT, data: { sessionId } })),
      tx
    );

  const recordSessionRevocation = (sessionId: string, tx: Knex) => recordRevocations([sessionId], tx);

  const revokeSessionCredential = async (sessionId: string) => {
    await revokeLease(sessionId).catch(() => {
      logger.warn({ sessionId }, `GitHub installation token revocation remains pending [sessionId=${sessionId}]`);
    });
  };

  const pruneClearedOrphanLeases = async () => {
    const clearedOrphans = leases()
      .whereNull("encryptedToken")
      .whereNotExists(
        sessions()
          .select("id")
          .whereRaw("?? = ??", [`${TableName.AgentVaultSession}.id`, `${TableName.AgentVaultGitHubLease}.sessionId`])
      )
      .orderBy("sessionId")
      .limit(ORPHAN_LEASE_BATCH_SIZE)
      .select("sessionId");
    await leases().whereIn("sessionId", clearedOrphans).delete();
  };

  const recordRevokedSessions = async (affected: { id: string }[], tx: Knex) => {
    const sessionIds = affected.map(({ id }) => id);
    if (sessionIds.length) await recordRevocations(sessionIds, tx);
    return sessionIds;
  };

  const denySession = (sessionId: string) =>
    db.transaction(async (tx) => {
      const revoked = await activeSessions(tx).where({ id: sessionId }).update({ revokedAt: new Date() }, "id");
      await recordRevokedSessions(revoked, tx);
    });

  const revocationConsumer: TEventConsumer<z.infer<typeof githubRevocationEventSchema>> = {
    name: "agent-vault-github-revocation",
    dataSchema: githubRevocationEventSchema,
    subscribesTo: (type) => type === GITHUB_REVOCATION_EVENT,
    handle: (events) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) => githubRevocationEventSchema.safeParse(event.data).data?.sessionId,
        concurrency: 5,
        handleEvent: async (event) => {
          const { data, failure } = parseEventPayload(event, githubRevocationEventSchema, "GitHub token revocation");
          if (failure) return failure;
          await revokeLease(data.sessionId);
          return { id: event.id, status: EventResultStatus.Delivered };
        }
      })
  };

  const start = async () => {
    queueService.start(QueueName.AgentVaultGitHubRevocation, async ({ data }) => {
      await revokeLease(data.sessionId, true);
    });
    // PostgreSQL is authoritative for pending credentials. Rebuild queue work after a backend or Redis restart.
    const pendingLeases = await leases()
      .leftJoin(
        TableName.AgentVaultSession,
        `${TableName.AgentVaultSession}.id`,
        `${TableName.AgentVaultGitHubLease}.sessionId`
      )
      .whereNotNull("encryptedToken")
      .select<{ sessionId: string; revokedAt: Date | null; expiresAt: Date | null }[]>(
        `${TableName.AgentVaultGitHubLease}.sessionId`,
        `${TableName.AgentVaultSession}.revokedAt`,
        `${TableName.AgentVaultSession}.expiresAt`
      );
    const ended: string[] = [];
    const pendingExpiries: Promise<unknown>[] = pendingLeases.flatMap(({ sessionId, expiresAt, revokedAt }) => {
      if (expiresAt && !revokedAt && expiresAt.getTime() > Date.now()) return [enqueueExpiry(sessionId, expiresAt)];
      ended.push(sessionId);
      return [];
    });
    if (ended.length) pendingExpiries.push(recordRevocations(ended));
    await Promise.all(pendingExpiries);
  };

  const revokeForGrants = async (grantIds: string[], tx: Knex) => {
    if (!grantIds.length) return [];
    const query = activeSessions(tx).whereRaw("\"githubDelegation\"->>'grantId' = ANY(?::text[])", [grantIds]);
    const affected = await query.update({ revokedAt: new Date() }, "id");
    return recordRevokedSessions(affected, tx);
  };

  const revokeForServiceChange = async (
    service: Pick<
      TAgentVaultServices,
      "id" | "credentialType" | "credentialConfig" | "hostPattern" | "allowedMethods" | "allowedPathPrefixes"
    >,
    tx: Knex
  ) => {
    const current =
      service.credentialType === AgentVaultCredentialType.GitHubApp
        ? GitHubDelegationCredentialSchema.safeParse(service.credentialConfig)
        : undefined;
    const candidates = await activeSessions(tx)
      .whereRaw("\"githubDelegation\"->'services' @> ?::jsonb", [JSON.stringify([{ id: service.id }])])
      .select("id", "githubDelegation", "expiresAt");
    const affected = candidates.filter(({ githubDelegation, expiresAt }) => {
      const original = githubSessionSchema.parse(githubDelegation);
      return (
        !current?.success ||
        !original.services.some(
          ({ id, host, httpPolicy }) =>
            id === service.id &&
            host === service.hostPattern &&
            httpPolicy &&
            keepsGitHubHttpPolicy(service, httpPolicy)
        ) ||
        !keepsGitHubScope(current.data, original.credential) ||
        !expiresAt ||
        Date.parse(original.issuedAt) + current.data.maxSessionSeconds * 1000 < expiresAt.getTime()
      );
    });
    if (!affected.length) return [];
    const revoked = await activeSessions(tx)
      .whereIn(
        "id",
        affected.map(({ id }) => id)
      )
      .update({ revokedAt: new Date() }, "id");
    return recordRevokedSessions(revoked, tx);
  };

  const revokeForRemovedService = async (serviceId: string, tx: Knex, bundleId?: string) => {
    const query = activeSessions(tx).whereRaw("\"githubDelegation\"->'services' @> ?::jsonb", [
      JSON.stringify([{ id: serviceId }])
    ]);
    if (bundleId) void query.whereRaw("\"githubDelegation\"->>'bundleId' = ?", [bundleId]);
    const revoked = await query.update({ revokedAt: new Date() }, "id");
    return recordRevokedSessions(revoked, tx);
  };

  const issueSessionCredential = async (session: TAgentVaultSessions, orgId: string) => {
    const snapshot = githubSessionSchema.parse(session.githubDelegation);
    const { expiresAt } = session;
    if (!expiresAt || expiresAt.getTime() <= Date.now()) {
      throw new ForbiddenRequestError({ message: "This GitHub session has expired." });
    }
    let issuedToken: string | undefined;
    try {
      await enqueueExpiry(session.id, expiresAt);
      const current = await ownedSessions().where({ id: session.id }).first("revokedAt");
      if (!current || current.revokedAt || expiresAt.getTime() <= Date.now()) {
        throw new ForbiddenRequestError({ message: "This GitHub session is no longer active." });
      }
      const cipher = await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
      const provider = await getInstallation(snapshot.credential.connectionId, session.projectId, orgId);
      const scope = await provider.resolveScope(snapshot.credential);
      const token = await provider.issueToken(scope, async (plainText, providerExpiresAt) => {
        issuedToken = plainText;
        // Retain revocation material independently of the authorization transaction before making it usable.
        await leases().insert({
          sessionId: session.id,
          orgId,
          providerExpiresAt,
          encryptedToken: cipher.encryptor({ plainText: Buffer.from(plainText) }).cipherTextBlob
        });
      });
      const deadline = token.expiresAt < expiresAt ? token.expiresAt : expiresAt;
      await db.transaction(async (tx) => {
        const locked = await ownedSessions(tx).where({ id: session.id }).forUpdate().first("revokedAt");
        if (!locked || locked.revokedAt || deadline.getTime() <= Date.now()) {
          throw new ForbiddenRequestError({ message: "This GitHub session is no longer active." });
        }
        await sessions(tx)
          .where({ id: session.id })
          .update({ githubDelegation: { ...snapshot, scope }, expiresAt: deadline });
        await leases(tx).where({ sessionId: session.id }).update({ verified: true });
      });
      if (deadline < expiresAt) await enqueueExpiry(session.id, deadline);
      return deadline;
    } catch (error) {
      const denied = await denySession(session.id).then(
        () => true,
        () => false
      );
      if (denied) {
        await revokeSessionCredential(session.id);
      } else {
        logger.error({ sessionId: session.id }, `Could not persist GitHub issuance failure [sessionId=${session.id}]`);
        if (issuedToken) {
          await revokeGitHubDelegationToken(issuedToken).catch(() => {
            logger.warn(
              { sessionId: session.id },
              `GitHub issuance cleanup will retry at the session deadline [sessionId=${session.id}]`
            );
          });
        }
      }
      throw error;
    }
  };

  const readSessionPolicies = async (
    session: TAgentVaultSessions,
    rows: Pick<
      TAgentVaultServices,
      "id" | "hostPattern" | "credentialType" | "credentialConfig" | "allowedMethods" | "allowedPathPrefixes"
    >[]
  ) => {
    if (!session.githubDelegation) return undefined;
    const snapshot = githubSessionSchema.parse(session.githubDelegation);
    const current = await ownedSessions().where({ id: session.id }).first("revokedAt", "expiresAt");
    if (!current?.expiresAt || current.revokedAt || current.expiresAt.getTime() <= Date.now()) return undefined;
    const currentDeadline = current.expiresAt.getTime();
    const grant = await grants().where({ id: snapshot.grantId, isActive: true }).first("id");
    const scopeStillAllowed = snapshot.services.every(({ id, host, httpPolicy }) => {
      const row = rows.find((service) => service.id === id && service.hostPattern === host);
      if (row?.credentialType !== AgentVaultCredentialType.GitHubApp || !httpPolicy) return false;
      const credential = GitHubDelegationCredentialSchema.safeParse(row.credentialConfig);
      return (
        credential.success &&
        keepsGitHubScope(credential.data, snapshot.credential) &&
        Date.parse(snapshot.issuedAt) + credential.data.maxSessionSeconds * 1000 >= currentDeadline &&
        keepsGitHubHttpPolicy(row, httpPolicy)
      );
    });
    if (!grant || !scopeStillAllowed) return undefined;
    return new Map(snapshot.services.map(({ id, httpPolicy }) => [id, httpPolicy]));
  };

  const readSessionCredential = async (
    session: TAgentVaultSessions,
    rows: Parameters<typeof readSessionPolicies>[1]
  ) => {
    if (!session.githubDelegation) return undefined;
    const servicePolicies = await readSessionPolicies(session, rows);
    if (!servicePolicies) {
      await denySession(session.id);
      await revokeSessionCredential(session.id);
      throw new ForbiddenRequestError({ message: "This GitHub session was revoked after its authorization changed." });
    }

    const lease = await leases().where({ sessionId: session.id, verified: true }).first();
    if (!lease?.encryptedToken || !lease.providerExpiresAt || lease.providerExpiresAt.getTime() <= Date.now())
      return undefined;
    const cipher = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: lease.orgId
    });
    return {
      token: cipher.decryptor({ cipherTextBlob: lease.encryptedToken }).toString("utf8"),
      servicePolicies
    };
  };

  return {
    describeInstallation,
    validateServiceCredential,
    prepareSession,
    issueSessionCredential,
    readSessionPolicies,
    readSessionCredential,
    recordSessionRevocation,
    pruneClearedOrphanLeases,
    revocationConsumer,
    revokeSessionCredential,
    revokeForGrants,
    revokeForServiceChange,
    revokeForRemovedService,
    start
  };
};

export type TAgentVaultGitHubService = ReturnType<typeof agentVaultGitHubServiceFactory>;
