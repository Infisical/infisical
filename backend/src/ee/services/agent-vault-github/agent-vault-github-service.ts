import { randomUUID } from "node:crypto";

import { Knex } from "knex";
import { z } from "zod";

import { TAgentVaultServices, TAgentVaultSessions } from "@app/db/schemas";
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

import { AgentVaultCredentialType } from "../agent-vault/agent-vault-enums";
import { TAgentVaultGitHubDALFactory } from "./agent-vault-github-dal";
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
type TServicePolicySource = Pick<
  TAgentVaultServices,
  "id" | "hostPattern" | "credentialType" | "credentialConfig" | "allowedMethods" | "allowedPathPrefixes"
>;

const keepsServicePolicy = (
  service: TServicePolicySource,
  original: TGitHubSession["services"][number],
  snapshot: TGitHubSession,
  deadline: Date
) => {
  if (
    service.id !== original.id ||
    service.hostPattern !== original.host ||
    service.credentialType !== AgentVaultCredentialType.GitHubApp
  )
    return false;

  const credential = GitHubDelegationCredentialSchema.safeParse(service.credentialConfig);
  return (
    credential.success &&
    keepsGitHubScope(credential.data, snapshot.credential) &&
    Date.parse(snapshot.issuedAt) + credential.data.maxSessionSeconds * 1000 >= deadline.getTime() &&
    keepsGitHubHttpPolicy(service, original.httpPolicy)
  );
};
type TAgentVaultGitHubDeps = {
  gitHubAppCredentials: TGitHubAppCredentialsSource;
  agentVaultGitHubDAL: TAgentVaultGitHubDALFactory;
  eventEmitter: TEventEmitter;
  kmsDataKeyService: TKmsDataKeyService;
  queueService: TQueueServiceFactory;
  connectionAccessService: Pick<TConnectionAccessService, "connectForProject" | "findById" | "reveal">;
};

const GITHUB_REVOCATION_EVENT = "agent-vault.github-token.revoked";
const githubRevocationEventSchema = z.object({ sessionId: z.string().uuid() });

export const agentVaultGitHubServiceFactory = (deps: TAgentVaultGitHubDeps) => {
  const { agentVaultGitHubDAL, queueService, kmsDataKeyService } = deps;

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
    const grant = await agentVaultGitHubDAL.lockGrant({ projectId, bundleId, orgId, actor }, tx);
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
    const lease = await agentVaultGitHubDAL.transaction(async (tx) => {
      const session = await agentVaultGitHubDAL.readOwnedSession(sessionId, tx);
      if (session && !session.revokedAt && (!session.expiresAt || session.expiresAt.getTime() > Date.now())) {
        if (isExpiry) throw new Error("Agent Vault GitHub session is still within its deadline");
        return undefined;
      }
      const credential = await agentVaultGitHubDAL.readLease({ sessionId }, tx);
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
      await agentVaultGitHubDAL.updateLease(sessionId, {
        encryptedToken: null,
        revokedAt: new Date(),
        lastRevokeFailureAt: null
      });
    } catch {
      await agentVaultGitHubDAL.updateLease(sessionId, { lastRevokeFailureAt: new Date() });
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

  const revokeSessionCredentials = (sessionIds: string[]) => Promise.all(sessionIds.map(revokeSessionCredential));

  const recordRevokedSessions = async (affected: { id: string }[], tx: Knex) => {
    const sessionIds = affected.map(({ id }) => id);
    if (sessionIds.length) await recordRevocations(sessionIds, tx);
    return sessionIds;
  };

  const denySession = (sessionId: string) =>
    agentVaultGitHubDAL.transaction(async (tx) => {
      const revoked = await agentVaultGitHubDAL.revokeSessions([sessionId], tx);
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
    const pendingLeases = await agentVaultGitHubDAL.findPendingLeases();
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
    const affected = await agentVaultGitHubDAL.revokeSessionsForGrants(grantIds, tx);
    return recordRevokedSessions(affected, tx);
  };

  const revokeForServiceChange = async (service: TServicePolicySource, tx: Knex) => {
    const candidates = await agentVaultGitHubDAL.findActiveSessionsWithService(service.id, tx);
    const affected = candidates.filter(({ githubDelegation, expiresAt }) => {
      const original = githubSessionSchema.parse(githubDelegation);
      return (
        !expiresAt || !original.services.some((policy) => keepsServicePolicy(service, policy, original, expiresAt))
      );
    });
    if (!affected.length) return [];
    const revoked = await agentVaultGitHubDAL.revokeSessions(
      affected.map(({ id }) => id),
      tx
    );
    return recordRevokedSessions(revoked, tx);
  };

  const revokeForRemovedService = async (serviceId: string, tx: Knex, bundleId?: string) => {
    const revoked = await agentVaultGitHubDAL.revokeSessionsForService(serviceId, bundleId, tx);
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
      const current = await agentVaultGitHubDAL.readOwnedSession(session.id);
      if (!current || current.revokedAt || expiresAt.getTime() <= Date.now()) {
        throw new ForbiddenRequestError({ message: "This GitHub session is no longer active." });
      }
      const cipher = await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
      const provider = await getInstallation(snapshot.credential.connectionId, session.projectId, orgId);
      const scope = await provider.resolveScope(snapshot.credential);
      const providerDeadline = await provider.issueToken(scope, async (plainText, providerExpiresAt) => {
        issuedToken = plainText;
        // Retain revocation material independently of the authorization transaction before making it usable.
        await agentVaultGitHubDAL.insertLease({
          sessionId: session.id,
          orgId,
          providerExpiresAt,
          encryptedToken: cipher.encryptor({ plainText: Buffer.from(plainText) }).cipherTextBlob
        });
      });
      const deadline = providerDeadline < expiresAt ? providerDeadline : expiresAt;
      await agentVaultGitHubDAL.transaction(async (tx) => {
        const locked = await agentVaultGitHubDAL.readOwnedSession(session.id, tx);
        if (!locked || locked.revokedAt || deadline.getTime() <= Date.now()) {
          throw new ForbiddenRequestError({ message: "This GitHub session is no longer active." });
        }
        await agentVaultGitHubDAL.verifyLease(
          session.id,
          { githubDelegation: { ...snapshot, scope }, expiresAt: deadline },
          tx
        );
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

  const readSessionPolicies = async (session: TAgentVaultSessions, rows: TServicePolicySource[]) => {
    if (!session.githubDelegation) return undefined;
    const snapshot = githubSessionSchema.parse(session.githubDelegation);
    const current = await agentVaultGitHubDAL.readOwnedSession(session.id);
    if (!current?.expiresAt || current.revokedAt || current.expiresAt.getTime() <= Date.now()) return undefined;
    const deadline = current.expiresAt;
    const grant = await agentVaultGitHubDAL.hasActiveGrant(snapshot.grantId);
    const scopeStillAllowed = snapshot.services.every((policy) =>
      rows.some((row) => keepsServicePolicy(row, policy, snapshot, deadline))
    );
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

    const lease = await agentVaultGitHubDAL.readLease({ sessionId: session.id, verified: true });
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
    pruneClearedOrphanLeases: agentVaultGitHubDAL.pruneClearedOrphanLeases,
    revocationConsumer,
    revokeSessionCredential,
    revokeSessionCredentials,
    revokeForGrants,
    revokeForServiceChange,
    revokeForRemovedService,
    start
  };
};

export type TAgentVaultGitHubService = ReturnType<typeof agentVaultGitHubServiceFactory>;
