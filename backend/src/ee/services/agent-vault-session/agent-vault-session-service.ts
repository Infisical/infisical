import { Knex } from "knex";

import { TAccessBundlePermissionService, TAgentVaultReach } from "@app/domains/agent-vault/agent-vault/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermission,
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { PgSqlLock, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAgentVaultAccessBundleDALFactory } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import { TAgentVaultDelegationDALFactory } from "../agent-vault-delegation/agent-vault-delegation-dal";
import { findCallerDelegation, resolveOnBehalfOfUser } from "../agent-vault-delegation/agent-vault-on-behalf-of-fns";
import type { TAgentVaultGitHubService } from "../agent-vault-github/agent-vault-github-service";
import { githubSessionSchema } from "../agent-vault-github/agent-vault-github-service";
import { TAgentVaultHookDALFactory } from "../agent-vault-hook/agent-vault-hook-dal";
import {
  assertAgentVaultHooksOnPlan,
  hookNotFoundByName,
  NO_SERVICE_HOOK,
  toServiceHookColumns
} from "../agent-vault-hook/agent-vault-hook-fns";
import { TAgentVaultLlmUsageDALFactory } from "../agent-vault-llm-usage/agent-vault-llm-usage-dal";
import { toSessionLlmUsageView } from "../agent-vault-llm-usage/agent-vault-llm-usage-fns";
import { markManagedMcpSessionsRevoked } from "../agent-vault-managed-mcp-gateway/agent-vault-managed-mcp-revocation";
import { TAgentVaultResolveDALFactory } from "../agent-vault-proxy/agent-vault-resolve-dal";
import { generateSessionLogKey, wrapSessionLogKey } from "../agent-vault-session-log/agent-vault-session-log-secrets";
import { TAgentVaultSkillBundleDALFactory } from "../agent-vault-skill/agent-vault-skill-bundle-dal";
import { TAgentVaultSkillDALFactory } from "../agent-vault-skill/agent-vault-skill-dal";
import { TAgentVaultVariableDALFactory } from "../agent-vault-variable/agent-vault-variable-dal";
import { findHostPatternConflicts } from "../agent-vault/agent-vault-conflict-fns";
import { isForeignKeyViolation } from "../agent-vault/agent-vault-db-error-fns";
import {
  AgentVaultCredentialType,
  AgentVaultMemberType,
  AgentVaultServiceType,
  AgentVaultSessionScope,
  AgentVaultSessionSource
} from "../agent-vault/agent-vault-enums";
import { toMcpAppView } from "../agent-vault/agent-vault-known-mcp-apps";
import {
  reachesNothing,
  serviceIdsReachedThrough,
  skillIdsReachedThrough,
  TAgentVaultServiceReach,
  TAgentVaultSkillReach
} from "../agent-vault/agent-vault-permission";
import { TAgentVaultSessionAccessBundleDALFactory } from "./agent-vault-session-access-bundle-dal";
import { TAgentVaultSessionDALFactory, TAgentVaultSessionListRow } from "./agent-vault-session-dal";
import {
  deriveSessionStatus,
  generateSessionToken,
  isSameSessionMetadata,
  TAgentVaultSessionMetadata
} from "./agent-vault-session-fns";
import {
  TAgentVaultInlineServiceInsert,
  TAgentVaultSessionInlineServiceDALFactory
} from "./agent-vault-session-inline-service-dal";
import {
  assertNoAccessBundleConflicts,
  assertNoServiceConflicts,
  assertNoOverrideConflicts,
  bindInlineOauthVariables,
  inlineOauthVariableIdsOf,
  prepareInlineServices,
  TInlineOauthVariableKeys,
  toInlineServiceSummary
} from "./agent-vault-session-inline-service-fns";
import {
  TAgentVaultInlineSkillInsert,
  TAgentVaultSessionInlineSkillDALFactory
} from "./agent-vault-session-inline-skill-dal";
import { prepareInlineSkills, toInlineSkillSummary } from "./agent-vault-session-inline-skill-fns";
import { TAgentVaultSessionServiceDALFactory } from "./agent-vault-session-service-dal";
import { TAgentVaultSessionSkillDALFactory } from "./agent-vault-session-skill-dal";
import {
  TAgentVaultSessionServiceSummary,
  TAgentVaultSessionSkillSummary,
  TGetSessionByIdDTO,
  TListSessionsDTO,
  TMintSessionDTO,
  TRevokeSessionDTO,
  TUpdateSessionDTO
} from "./agent-vault-session-types";

export const AGENT_VAULT_SESSION_DEFAULT_TTL = "7d";
export const AGENT_VAULT_SESSION_TTL_NEVER = "never";
// Past roughly 1e8 days the expiry overflows Date and Postgres rejects the row as a 500. A century is
// far beyond any real lifetime and keeps the message honest; "never" exists for no expiry at all.
export const AGENT_VAULT_SESSION_MAX_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;
// The user an on-behalf-of session acts for didn't start it and may not know it exists, so it is short by default.
// It should probably have a maximum too, but for now any TTL is allowed, never included.
export const AGENT_VAULT_ON_BEHALF_OF_SESSION_DEFAULT_TTL = "1h";

type TAgentVaultSessionServiceFactoryDep = {
  agentVaultSessionDAL: TAgentVaultSessionDALFactory;
  agentVaultHookDAL: Pick<TAgentVaultHookDALFactory, "findByNamesForService" | "findNamesByIds">;
  agentVaultSessionAccessBundleDAL: TAgentVaultSessionAccessBundleDALFactory;
  agentVaultSessionInlineServiceDAL: Pick<
    TAgentVaultSessionInlineServiceDALFactory,
    "insertForSession" | "findSummariesBySessionIds" | "deleteSecretsBySessionId"
  >;
  agentVaultSessionServiceDAL: Pick<TAgentVaultSessionServiceDALFactory, "insertMany" | "findSummariesBySessionIds">;
  agentVaultSessionSkillDAL: Pick<TAgentVaultSessionSkillDALFactory, "insertMany" | "findSummariesBySessionIds">;
  agentVaultSessionInlineSkillDAL: Pick<
    TAgentVaultSessionInlineSkillDALFactory,
    "insertForSession" | "findSummariesBySessionIds" | "deleteFilesBySessionId"
  >;
  agentVaultAccessBundleDAL: Pick<TAgentVaultAccessBundleDALFactory, "find" | "lockByIdInProject">;
  agentVaultServiceDAL: Pick<
    TAgentVaultServiceDALFactory,
    "find" | "findByAccessBundleId" | "lockByAccessBundleId" | "findCatalogByNames" | "findIdsInBundles"
  >;
  agentVaultVariableDAL: Pick<TAgentVaultVariableDALFactory, "findKeys" | "findOauthForResolve">;
  agentVaultSkillDAL: Pick<TAgentVaultSkillDALFactory, "findByNamesInProject">;
  agentVaultSkillBundleDAL: Pick<TAgentVaultSkillBundleDALFactory, "findSkillIdsInBundles" | "findSkillsForBundle">;
  agentVaultDelegationDAL: Pick<TAgentVaultDelegationDALFactory, "findForIdentity" | "coversUser">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany" | "delete">;
  agentVaultResolveDAL: Pick<TAgentVaultResolveDALFactory, "findServiceOverrides">;
  userDAL: Pick<TUserDALFactory, "findOne">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">;
  accessBundlePermissionService: TAccessBundlePermissionService;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  kmsDataKeyService: TKmsDataKeyService;
  licenseService: Pick<TLicenseService, "getPlan">;
  agentVaultLlmUsageDAL: Pick<TAgentVaultLlmUsageDALFactory, "findBySessionIds">;
  sessionService: Pick<TSessionService, "revokeSession">;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry">;
  agentVaultGitHubService: Pick<
    TAgentVaultGitHubService,
    "prepareSession" | "issueSessionCredential" | "recordSessionRevocation" | "revokeSessionCredential"
  >;
};

export type TAgentVaultSessionServiceFactory = ReturnType<typeof agentVaultSessionServiceFactory>;

const readHostPattern = (type: AgentVaultServiceType, hostPattern?: string | null) =>
  type === AgentVaultServiceType.Http || type === AgentVaultServiceType.Mcp ? (hostPattern ?? null) : null;

export const agentVaultSessionServiceFactory = ({
  agentVaultSessionDAL,
  agentVaultHookDAL,
  agentVaultSessionAccessBundleDAL,
  agentVaultSessionInlineServiceDAL,
  agentVaultSessionServiceDAL,
  agentVaultSessionSkillDAL,
  agentVaultSessionInlineSkillDAL,
  agentVaultAccessBundleDAL,
  agentVaultServiceDAL,
  agentVaultVariableDAL,
  agentVaultSkillDAL,
  agentVaultSkillBundleDAL,
  agentVaultDelegationDAL,
  resourceMetadataDAL,
  agentVaultResolveDAL,
  userDAL,
  orgDAL,
  accessBundlePermissionService,
  actorContextService,
  kmsDataKeyService,
  licenseService,
  agentVaultLlmUsageDAL,
  sessionService,
  keyStore,
  agentVaultGitHubService
}: TAgentVaultSessionServiceFactoryDep) => {
  const requireSessionActor = (ctx: TMintSessionDTO["ctx"]) => {
    if (ctx.principal.type !== ActorType.USER && ctx.principal.type !== ActorType.IDENTITY) {
      throw new BadRequestError({ message: "Only a user or machine identity can hold an Agent Vault session" });
    }
    return { type: ctx.principal.type, id: ctx.principal.id };
  };

  const toSessionView = ({
    userId,
    identityId,
    onBehalfOfUserId,
    onBehalfOfUserName,
    oauthTokenSessionId,
    oauthClientId,
    oauthClientName,
    githubDelegation,
    githubProviderExpiresAt,
    githubTokenRevokedAt,
    githubLastRevokeFailureAt,
    ...session
  }: TAgentVaultSessionListRow) => {
    const github = githubSessionSchema.safeParse(githubDelegation);
    return {
      ...session,
      // The app an MCP session was signed in from. Null for a session minted with a token.
      client:
        session.source === AgentVaultSessionSource.App && oauthClientId
          ? toMcpAppView({ clientId: oauthClientId, clientName: oauthClientName ?? oauthClientId })
          : null,
      status: deriveSessionStatus({
        ...session,
        userId,
        identityId,
        onBehalfOfUserId,
        onBehalfOfUserName,
        oauthTokenSessionId
      }),
      ...(github.success &&
        github.data.scope && {
          github: {
            repositories: github.data.scope.repositories.map(({ fullName }) => fullName),
            permissions: github.data.scope.permissions,
            providerExpiresAt: githubProviderExpiresAt ?? null,
            tokenRevokedAt: githubTokenRevokedAt ?? null,
            lastRevokeFailureAt: githubLastRevokeFailureAt ?? null
          }
        })
    };
  };

  // Rows written by one statement share a createdAt, so each gets its own, one millisecond apart, to keep the
  // order the keys were sent in.
  const insertSessionMetadata = async (
    { orgId, sessionId, metadata }: { orgId: string; sessionId: string; metadata: TAgentVaultSessionMetadata },
    tx: Knex
  ) => {
    const now = Date.now();
    const rows = Object.entries(metadata).map(([key, value], index) => ({
      key,
      value,
      orgId,
      agentVaultSessionId: sessionId,
      createdAt: new Date(now + index)
    }));
    await resourceMetadataDAL.insertMany(rows, tx);
  };

  const findSessionMetadata = async (sessionIds: string[], tx?: Knex) => {
    const entriesBySession = new Map<string, [string, string][]>();
    if (!sessionIds.length) return new Map<string, TAgentVaultSessionMetadata>();
    const rows = await resourceMetadataDAL.find(
      { $in: { agentVaultSessionId: sessionIds } },
      {
        sort: [
          ["createdAt", "asc"],
          ["id", "asc"]
        ],
        tx
      }
    );
    rows.forEach((row) => {
      const entries = entriesBySession.get(row.agentVaultSessionId!);
      if (entries) entries.push([row.key, row.value ?? ""]);
      else entriesBySession.set(row.agentVaultSessionId!, [[row.key, row.value ?? ""]]);
    });
    return new Map(
      [...entriesBySession].map(([sessionId, entries]): [string, TAgentVaultSessionMetadata] => [
        sessionId,
        Object.fromEntries(entries)
      ])
    );
  };

  // A deleted variable is left out, and its service then names none.
  const findInlineOauthVariableKeys = async (
    rows: { projectId: string; credentialType: string; credentialConfig?: unknown }[]
  ): Promise<TInlineOauthVariableKeys> => {
    const variableIds = inlineOauthVariableIdsOf(rows);
    if (!variableIds.length) return new Map();
    const variables = await agentVaultVariableDAL.findOauthForResolve({ variableIds, projectId: rows[0].projectId });
    return new Map(variables.map((variable) => [variable.id, { id: variable.id, key: variable.key }]));
  };

  const findInlineHookNames = async (
    rows: { projectId: string; hookId?: string | null }[]
  ): Promise<ReadonlyMap<string, string>> => {
    const hookIds = rows.flatMap((row) => (row.hookId ? [row.hookId] : []));
    if (!hookIds.length) return new Map();
    return agentVaultHookDAL.findNamesByIds({ ids: hookIds, projectId: rows[0].projectId });
  };

  // Each session's services or skills, listed by name or sent inline, as one list in the order they were sent. A listed
  // one is read from the live catalog, so one the reader no longer reaches is left out, the same as a deleted one: its
  // later name, description and hosts are the catalog's to show, not the session's. The reach is read only when a
  // session lists something.
  const findSessionEntries = async <
    TInlineRow extends { sessionId: string; position: number },
    TListedRow extends { sessionId: string; position: number; id: string },
    TEntry
  >({
    sessionIds,
    loadInline,
    loadListed,
    loadReachableIds,
    fromInline,
    fromListed
  }: {
    sessionIds: string[];
    loadInline: (sessionIds: string[]) => Promise<TInlineRow[]>;
    loadListed: (sessionIds: string[]) => Promise<TListedRow[]>;
    loadReachableIds: () => Promise<string[] | null>;
    fromInline: (row: TInlineRow) => TEntry;
    fromListed: (row: TListedRow) => TEntry;
  }) => {
    const [inlineRows, allListedRows] = await Promise.all([loadInline(sessionIds), loadListed(sessionIds)]);
    const reachableIds = allListedRows.length ? await loadReachableIds() : null;
    const reachable = reachableIds === null ? null : new Set(reachableIds);
    const listedRows = reachable ? allListedRows.filter((row) => reachable.has(row.id)) : allListedRows;
    const bySession = new Map<string, { position: number; entry: TEntry }[]>();
    const add = (sessionId: string, position: number, entry: TEntry) => {
      bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), { position, entry }]);
    };
    inlineRows.forEach((row) => add(row.sessionId, row.position, fromInline(row)));
    listedRows.forEach((row) => add(row.sessionId, row.position, fromListed(row)));
    return (sessionId: string) =>
      (bySession.get(sessionId) ?? []).sort((a, b) => a.position - b.position).map(({ entry }) => entry);
  };

  // An inline service's OAuth variable key is a variable read, as on a bundle's services.
  const findSessionServices = (sessionIds: string[], readerReach: TAgentVaultReach, permission: ProjectPermission) => {
    const canReadVariables = permission.can({
      action: ProjectPermissionAgentVaultVariableActions.Read,
      subject: ProjectPermissionSub.AgentVaultVariables
    });
    const canReadHooks = permission.can({
      action: ProjectPermissionAgentVaultHookActions.Read,
      subject: ProjectPermissionSub.AgentVaultHooks
    });
    // Filled once the inline rows are loaded, which findSessionEntries awaits before it maps any of them.
    let oauthVariables: TInlineOauthVariableKeys = new Map();
    let hookNames: ReadonlyMap<string, string> | undefined;
    return findSessionEntries({
      sessionIds,
      loadInline: async (ids) => {
        const rows = await agentVaultSessionInlineServiceDAL.findSummariesBySessionIds(ids);
        [oauthVariables, hookNames] = await Promise.all([
          canReadVariables ? findInlineOauthVariableKeys(rows) : oauthVariables,
          canReadHooks ? findInlineHookNames(rows) : undefined
        ]);
        return rows;
      },
      loadListed: (ids) => agentVaultSessionServiceDAL.findSummariesBySessionIds(ids),
      loadReachableIds: () => serviceIdsReachedThrough(agentVaultServiceDAL, readerReach),
      fromInline: (row): TAgentVaultSessionServiceSummary => ({
        ...toInlineServiceSummary(row, oauthVariables, hookNames),
        isInline: true
      }),
      fromListed: ({ id, name, type, description, hostPattern }): TAgentVaultSessionServiceSummary => ({
        id,
        name,
        type,
        description,
        hostPattern: readHostPattern(type, hostPattern),
        isInline: false
      })
    });
  };

  const findSessionSkills = (sessionIds: string[], readerReach: TAgentVaultReach) =>
    findSessionEntries({
      sessionIds,
      loadInline: (ids) => agentVaultSessionInlineSkillDAL.findSummariesBySessionIds(ids),
      loadListed: (ids) => agentVaultSessionSkillDAL.findSummariesBySessionIds(ids),
      loadReachableIds: () => skillIdsReachedThrough(agentVaultSkillBundleDAL, readerReach),
      fromInline: (row): TAgentVaultSessionSkillSummary => toInlineSkillSummary(row),
      fromListed: ({ id, name, description }): TAgentVaultSessionSkillSummary => ({
        id,
        name,
        description,
        isInline: false
      })
    });

  const withSessionServicesAndSkills = async <T extends { id: string }>(
    sessions: T[],
    readerReach: TAgentVaultReach,
    permission: ProjectPermission
  ) => {
    const sessionIds = sessions.map((session) => session.id);
    const [servicesOf, skillsOf] = await Promise.all([
      findSessionServices(sessionIds, readerReach, permission),
      findSessionSkills(sessionIds, readerReach)
    ]);
    return sessions.map((session) => ({ ...session, services: servicesOf(session.id), skills: skillsOf(session.id) }));
  };

  const findLlmUsage = async (sessionIds: string[]) => {
    const { rows, unknownRows } = await agentVaultLlmUsageDAL.findBySessionIds(sessionIds);
    const group = <T extends { sessionId: string }>(entries: T[]) => {
      const bySession = new Map<string, T[]>();
      for (const entry of entries) {
        const list = bySession.get(entry.sessionId);
        if (list) list.push(entry);
        else bySession.set(entry.sessionId, [entry]);
      }
      return bySession;
    };
    const rowsBySession = group(rows);
    const unknownBySession = group(unknownRows);
    return (sessionId: string) =>
      toSessionLlmUsageView(rowsBySession.get(sessionId) ?? [], unknownBySession.get(sessionId) ?? []);
  };

  const withServicesSkillsAndMetadata = async <T extends { id: string }>(
    sessions: T[],
    readerReach: TAgentVaultReach,
    permission: ProjectPermission
  ) => {
    const sessionIds = sessions.map((session) => session.id);
    const [withServices, metadataBySession, llmUsageOf] = await Promise.all([
      withSessionServicesAndSkills(sessions, readerReach, permission),
      findSessionMetadata(sessionIds),
      findLlmUsage(sessionIds)
    ]);
    return withServices.map((session) => ({
      ...session,
      metadata: metadataBySession.get(session.id) ?? {},
      llmUsage: llmUsageOf(session.id)
    }));
  };

  const resolveSessionTtl = (ttl: string | undefined, isOnBehalfOf: boolean) =>
    ttl ?? (isOnBehalfOf ? AGENT_VAULT_ON_BEHALF_OF_SESSION_DEFAULT_TTL : AGENT_VAULT_SESSION_DEFAULT_TTL);

  const mintSession = async ({
    projectId,
    ctx,
    accessBundle,
    services = [],
    skills = [],
    actorName,
    actorEmail,
    ttl: requestedTtl,
    onBehalfOf,
    label,
    metadata = {}
  }: TMintSessionDTO) => {
    const caller = requireSessionActor(ctx);
    // The rest of mint, the junction table and resolve all work on a list; a session holds at most one bundle.
    const accessBundles = accessBundle ? [accessBundle] : [];
    const ttl = resolveSessionTtl(requestedTtl, Boolean(onBehalfOf));

    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.Create,
      subject: ProjectPermissionSub.AgentVaultSessions
    });

    if (!accessBundles.length && !services.length && !skills.length) {
      throw new BadRequestError({
        message: "Set the access bundle this session should carry, or list the services or skills it should have."
      });
    }

    // A string is a service's name and an object is a service sent inline. Each keeps its place in the list: the
    // session reads its services back in that order, and an inline service's errors point at it.
    const serviceEntries = services.flatMap((entry, position) =>
      typeof entry === "string" ? [{ name: entry, position }] : []
    );
    const inlineEntries = services.flatMap((entry, position) =>
      typeof entry === "string" ? [] : [{ input: entry, position }]
    );

    // An inline service names its own hosts and credentials, the same call as writing a bundle's services.
    if (
      inlineEntries.length &&
      permission.cannot({
        action: ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices,
        subject: ProjectPermissionSub.AgentVaultSessions
      })
    ) {
      throw new ForbiddenRequestError({
        message: `You are not allowed to ${ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices} on ${ProjectPermissionSub.AgentVaultSessions}. Use an access bundle or list the project's services by name instead.`
      });
    }

    // Skills the same way, with positions of their own.
    const skillEntries = skills.flatMap((entry, position) =>
      typeof entry === "string" ? [{ name: entry, position }] : []
    );
    const inlineSkillEntries = skills.flatMap((entry, position) =>
      typeof entry === "string" ? [] : [{ input: entry, position }]
    );
    if (
      inlineSkillEntries.length &&
      permission.cannot({
        action: ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills,
        subject: ProjectPermissionSub.AgentVaultSessions
      })
    ) {
      throw new ForbiddenRequestError({
        message: `You are not allowed to ${ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills} on ${ProjectPermissionSub.AgentVaultSessions}. Use an access bundle or list the project's skills by name instead.`
      });
    }

    let preparedInlineServices = prepareInlineServices(
      inlineEntries.map(({ input }) => input),
      inlineEntries.map(({ position }) => position)
    );
    // An OAuth variable's tokens go to the hosts this session's service names, as a typed {{KEY}} would send a value, so
    // naming one takes ReadValue too, checked before the lookup so a missing key can't be told from one the caller may
    // not read.
    if (preparedInlineServices.some((service) => service.oauthVariableKey)) {
      permission.assert({
        action: ProjectPermissionAgentVaultVariableActions.ReadValue,
        subject: ProjectPermissionSub.AgentVaultVariables
      });
      preparedInlineServices = bindInlineOauthVariables(
        preparedInlineServices,
        await agentVaultVariableDAL.findKeys({ projectId, owner: null })
      );
    }
    // Naming a saved hook takes reading hooks, and the plan's hooks feature, as setting one on a project service does.
    const inlineHookNames = [
      ...new Set(preparedInlineServices.flatMap((service) => (service.hook ? [service.hook.name] : [])))
    ];
    if (inlineHookNames.length) {
      permission.assert({
        action: ProjectPermissionAgentVaultHookActions.Read,
        subject: ProjectPermissionSub.AgentVaultHooks
      });
      await assertAgentVaultHooksOnPlan(licenseService, ctx.org.id);
    }
    const canReadHooks = permission.can({
      action: ProjectPermissionAgentVaultHookActions.Read,
      subject: ProjectPermissionSub.AgentVaultHooks
    });
    const preparedInlineSkills = prepareInlineSkills(
      inlineSkillEntries.map(({ input }) => input),
      inlineSkillEntries.map(({ position }) => position)
    );

    const bundles = accessBundles.length
      ? await agentVaultAccessBundleDAL.find({ projectId, $in: { name: accessBundles } })
      : [];
    const bundlesByName = new Map(bundles.map((bundle) => [bundle.name, bundle]));
    // An unknown name reads like an ungranted one, so the error never confirms that a bundle exists.
    const firstUnreachable = (reachable: string[] | null) =>
      accessBundles.find((name) => {
        const bundle = bundlesByName.get(name);
        return !bundle || (reachable !== null && !reachable.includes(bundle.id));
      });

    const listedServices = serviceEntries.length
      ? await agentVaultServiceDAL.findCatalogByNames({ projectId, names: serviceEntries.map(({ name }) => name) })
      : [];
    const servicesByName = new Map(listedServices.map((service) => [service.name, service]));
    // A service is listed through a grant on it or a bundle it is in, the bundle being the same reach a session's bundle
    // needs. An unknown name reads like one out of reach, so the error never confirms that a service exists.
    const firstUnreachableService = async (reach: TAgentVaultServiceReach) => {
      if (!serviceEntries.length) return undefined;
      const reachableIds = await serviceIdsReachedThrough(agentVaultServiceDAL, reach);
      const reachable = reachableIds === null ? null : new Set(reachableIds);
      return serviceEntries.find(({ name }) => {
        const service = servicesByName.get(name);
        return !service || (reachable !== null && !reachable.has(service.id));
      })?.name;
    };

    const listedSkills = skillEntries.length
      ? await agentVaultSkillDAL.findByNamesInProject({ projectId, names: skillEntries.map(({ name }) => name) })
      : [];
    const skillsByName = new Map(listedSkills.map((skill) => [skill.name, skill]));
    // The same reach as a listed service.
    const firstUnreachableSkill = async (reach: TAgentVaultSkillReach) => {
      if (!skillEntries.length) return undefined;
      const reachableIds = await skillIdsReachedThrough(agentVaultSkillBundleDAL, reach);
      const reachable = reachableIds === null ? null : new Set(reachableIds);
      return skillEntries.find(({ name }) => {
        const skill = skillsByName.get(name);
        return !skill || (reachable !== null && !reachable.has(skill.id));
      })?.name;
    };

    let onBehalfOfUser: Awaited<ReturnType<typeof resolveOnBehalfOfUser>> | null = null;
    // What resolve will reach for this session's owner: the caller's, or on a user's behalf what both reach the same way.
    let ownerReach: TAgentVaultReach;
    if (onBehalfOf) {
      // A session on a user's behalf can use only what both the user and the identity reach. The delegation is checked
      // first and the identity's own grants next, so an identity learns nothing about who is in the org until an admin
      // has delegated it and granted it what it asks for.
      const delegation = await findCallerDelegation({ agentVaultDelegationDAL }, { projectId, ctx });
      const identityReach = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
      const notGrantedToIdentity = firstUnreachable(identityReach.accessBundleIds);
      if (notGrantedToIdentity) {
        throw new BadRequestError({
          name: "AccessBundleNotGranted",
          message: `No access bundle named '${notGrantedToIdentity}' is granted to this machine identity. A session on behalf of a user can use only bundles granted to both the user and the machine identity, so check the name, or ask an Agent Vault admin to grant the bundle to the machine identity.`
        });
      }
      const serviceOutOfIdentityReach = await firstUnreachableService(identityReach);
      if (serviceOutOfIdentityReach) {
        throw new BadRequestError({
          name: "ServiceNotGranted",
          message: `This machine identity can't use a service called '${serviceOutOfIdentityReach}'. A session on behalf of a user can use only services granted to both the user and the machine identity, so check the name, or ask an Agent Vault admin to grant the machine identity the service or an access bundle that holds it.`
        });
      }
      const skillOutOfIdentityReach = await firstUnreachableSkill(identityReach);
      if (skillOutOfIdentityReach) {
        throw new BadRequestError({
          name: "SkillNotGranted",
          message: `This machine identity can't use a skill called '${skillOutOfIdentityReach}'. A session on behalf of a user can use only skills granted to both the user and the machine identity, so check the name, or ask an Agent Vault admin to grant the machine identity the skill or an access bundle that holds it.`
        });
      }
      // A request with only inline skills names nothing the checks above refuse, so without this an identity granted
      // nothing would reach the user lookup, whose answers tell who is in the org. The lists hold back the same way.
      if (reachesNothing(identityReach)) {
        throw new BadRequestError({
          name: "AccessBundleNotGranted",
          message:
            "Nothing in this project is granted to this machine identity. A session on behalf of a user needs at least one access bundle, service or skill granted to it, even when it sends its own services or skills, so ask an Agent Vault admin to grant the machine identity one."
        });
      }

      onBehalfOfUser = await resolveOnBehalfOfUser(
        { agentVaultDelegationDAL, userDAL, orgDAL, accessBundlePermissionService, actorContextService },
        { projectId, ctx, onBehalfOf, delegation }
      );
      // getProjectPermission leaves the last actor it ran for in the request context, where the audit log reads the
      // caller's permission metadata. Running the caller's check again, memoized so it costs no query, puts it back.
      await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });

      const notGrantedToUser = firstUnreachable(onBehalfOfUser.reach.accessBundleIds);
      if (notGrantedToUser) {
        throw new BadRequestError({
          name: "AccessBundleNotGranted",
          message: `No access bundle named '${notGrantedToUser}' is granted to '${onBehalfOfUser.identifier}'. Check the name, or ask an Agent Vault admin to grant it to them.`
        });
      }
      const serviceOutOfUserReach = await firstUnreachableService(onBehalfOfUser.reach);
      if (serviceOutOfUserReach) {
        throw new BadRequestError({
          name: "ServiceNotGranted",
          message: `'${onBehalfOfUser.identifier}' can't use a service called '${serviceOutOfUserReach}'. Check the name, or ask an Agent Vault admin to grant them the service or an access bundle that holds it.`
        });
      }
      const skillOutOfUserReach = await firstUnreachableSkill(onBehalfOfUser.reach);
      if (skillOutOfUserReach) {
        throw new BadRequestError({
          name: "SkillNotGranted",
          message: `'${onBehalfOfUser.identifier}' can't use a skill called '${skillOutOfUserReach}'. Check the name, or ask an Agent Vault admin to grant them the skill or an access bundle that holds it.`
        });
      }
      // Resolve reaches a service only the way both of them do, through a bundle granted to both or a grant on the
      // service held by both, so a service each reaches another way would never arrive. The skills fetch is the same.
      ownerReach = accessBundlePermissionService.intersectReach(identityReach, onBehalfOfUser.reach);
      const serviceOutOfSharedReach = await firstUnreachableService(ownerReach);
      if (serviceOutOfSharedReach) {
        throw new BadRequestError({
          name: "ServiceNotGranted",
          message: `The service '${serviceOutOfSharedReach}' isn't granted to both this machine identity and '${onBehalfOfUser.identifier}' the same way. A session on behalf of a user can use only services both are granted directly or through the same access bundle.`
        });
      }
      const skillOutOfSharedReach = await firstUnreachableSkill(ownerReach);
      if (skillOutOfSharedReach) {
        throw new BadRequestError({
          name: "SkillNotGranted",
          message: `The skill '${skillOutOfSharedReach}' isn't granted to both this machine identity and '${onBehalfOfUser.identifier}' the same way. A session on behalf of a user can use only skills both are granted directly or through the same access bundle.`
        });
      }
    } else {
      ownerReach = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
      const notGranted = firstUnreachable(ownerReach.accessBundleIds);
      if (notGranted) {
        throw new BadRequestError({
          name: "AccessBundleNotGranted",
          message: `No access bundle named '${notGranted}' is granted to you. Check the name, or ask an Agent Vault admin to grant it.`
        });
      }
      const serviceOutOfReach = await firstUnreachableService(ownerReach);
      if (serviceOutOfReach) {
        throw new BadRequestError({
          name: "ServiceNotGranted",
          message: `You can't use a service called '${serviceOutOfReach}'. Check the name, or ask an Agent Vault admin to grant you the service or an access bundle that holds it.`
        });
      }
      const skillOutOfReach = await firstUnreachableSkill(ownerReach);
      if (skillOutOfReach) {
        throw new BadRequestError({
          name: "SkillNotGranted",
          message: `You can't use a skill called '${skillOutOfReach}'. Check the name, or ask an Agent Vault admin to grant you the skill or an access bundle that holds it.`
        });
      }
    }

    // A skill sent with the session that has the name of one in its bundle is refused, as an inline service is: each skill
    // installs as a folder of its name, so the agent could have only one, and quietly dropping the bundle's would hide that
    // from whoever put it there. One that joins the bundle later loses to the bundle's at fetch.
    if (preparedInlineSkills.length && accessBundles.length) {
      const sentNames = new Set(preparedInlineSkills.map((skill) => skill.name));
      for (const name of accessBundles) {
        const bundle = bundlesByName.get(name)!;
        // eslint-disable-next-line no-await-in-loop
        const clash = (await agentVaultSkillBundleDAL.findSkillsForBundle(bundle.id)).find((skill) =>
          sentNames.has(skill.name)
        );
        if (clash) {
          throw new BadRequestError({
            name: "SkillConflict",
            message: `The skill '${clash.name}' you sent has the same name as one in the access bundle '${bundle.name}', and an agent can install only one skill by a name. Give the one you send another name in its SKILL.md.`
          });
        }
      }
    }

    // Two services for one host would leave the proxy to guess which credential a request means. A service the session
    // names that its bundle also holds is the same service, and resolve sends it once. A fast failure off the replica,
    // like the inline check below: the check that counts runs again in the transaction, under the lock that adding a
    // service to a bundle and changing a service's hosts take.
    const orderedServices = serviceEntries.map(({ name, position }) => ({
      service: servicesByName.get(name)!,
      position
    }));
    const assertNoServiceHostConflicts = async (tx?: Knex) => {
      if (!orderedServices.length) return;
      const current = tx
        ? await agentVaultServiceDAL.find({ $in: { id: orderedServices.map(({ service }) => service.id) } }, { tx })
        : [];
      const freshServices = orderedServices.map(({ service }) => {
        if (!tx) return service;
        const fresh = current.find((currentService) => currentService.id === service.id);
        // Deleted since the catalog read, so it reads like any name the caller can't use.
        if (!fresh) {
          throw new BadRequestError({
            name: "ServiceNotGranted",
            message: `You can't use a service called '${service.name}'. Check the name, or ask an Agent Vault admin to grant you the service or an access bundle that holds it.`
          });
        }
        return { ...service, hostPattern: fresh.hostPattern ?? null };
      });
      const sessionServices = (
        await Promise.all(
          accessBundles.map((name) => agentVaultServiceDAL.findByAccessBundleId(bundlesByName.get(name)!.id, tx))
        )
      ).flat();
      const throughBundleIds = new Set(sessionServices.map(({ id }) => id));
      freshServices.forEach((service) => {
        const [conflict] = findHostPatternConflicts(
          service.hostPattern ?? null,
          sessionServices.filter((other) => other.id !== service.id)
        );
        if (conflict) {
          throw new BadRequestError({
            name: "ServiceHostConflict",
            message: `The services '${service.name}' and '${conflict.serviceName}' both cover ${conflict.patterns.join(", ")}, so one session can't carry both. Leave one of them out.`
          });
        }
        sessionServices.push(service);
      });
      assertNoServiceConflicts(preparedInlineServices, freshServices);
      // Resolve lets an override win over an inline service of its name, so one that takes the name is refused here
      // rather than left out of the session without a word. A listed service that the session's bundle also holds is sent as
      // the bundle's, whose services the bundle check below covers.
      if (preparedInlineServices.length && ownerReach.accessBundleIds !== null) {
        const overrides = await agentVaultResolveDAL.findServiceOverrides(
          {
            projectId,
            accessBundleIds: ownerReach.accessBundleIds,
            services: freshServices
              .filter(({ id }) => !throughBundleIds.has(id))
              .map(({ id, hostPattern }) => ({ id, hostPattern: hostPattern ?? null }))
          },
          tx
        );
        assertNoOverrideConflicts(preparedInlineServices, overrides);
      }
    };
    await assertNoServiceHostConflicts();

    // A fast failure only: the check that counts runs again in the transaction, under the lock renames take.
    const assertNoBundleConflicts = async (tx?: Knex) => {
      if (!preparedInlineServices.length) return;
      for (const name of accessBundles) {
        const bundle = bundlesByName.get(name)!;
        // eslint-disable-next-line no-await-in-loop
        const bundleServices = await agentVaultServiceDAL.findByAccessBundleId(bundle.id, tx);
        assertNoAccessBundleConflicts(preparedInlineServices, { name: bundle.name, services: bundleServices });
      }
    };
    await assertNoBundleConflicts();

    // Sealed before the transaction: with an external KMS this is a network call, and the transaction stays short.
    // Each value is sealed on its own, the way a project's services keep them, so the two can share one table. An
    // inline skill's files are sealed whole, the way a project skill's versions are.
    let encrypt: ((plainText: Buffer) => Buffer) | null = null;
    if (preparedInlineServices.some((service) => service.secrets) || preparedInlineSkills.length) {
      const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId
      });
      encrypt = (plainText) => encryptor({ plainText }).cipherTextBlob;
    }
    const seal = (value: unknown) => encrypt!(Buffer.from(JSON.stringify(value)));
    const inlineServiceRows: TAgentVaultInlineServiceInsert[] = preparedInlineServices.map(
      ({ secrets, customHeaders, substitutions, oauthVariableKey, hook, ...service }) => ({
        ...service,
        projectId,
        credentialType: service.credentialConfig.type,
        encryptedCredential: secrets?.credential ? seal(secrets.credential) : null,
        customHeaders: customHeaders.map((header, index) => ({
          ...header,
          encryptedValue: seal({ value: secrets!.customHeaders[index] })
        })),
        substitutions: substitutions.map((substitution, index) => ({
          ...substitution,
          encryptedValue: seal({ value: secrets!.substitutions[index] })
        }))
      })
    );
    const inlineSkillRows: TAgentVaultInlineSkillInsert[] = preparedInlineSkills.map((skill) => ({
      projectId,
      position: skill.position,
      name: skill.name,
      description: skill.description,
      encryptedFiles: encrypt!(skill.serialized),
      sha256: skill.sha256,
      sizeBytes: skill.sizeBytes,
      fileCount: skill.fileCount
    }));
    const orderedSkills = skillEntries.map(({ name, position }) => ({
      skill: skillsByName.get(name)!,
      position
    }));

    const ttlMs = ttl === AGENT_VAULT_SESSION_TTL_NEVER ? null : ms(ttl);
    const expiresAt = ttlMs === null ? null : new Date(Date.now() + ttlMs);
    const { token, tokenHash } = generateSessionToken();

    const sessionId = crypto.nativeCrypto.randomUUID();
    const encryptedSessionLogKey = await wrapSessionLogKey(
      { projectId, sessionId, sessionLogKey: generateSessionLogKey() },
      kmsDataKeyService
    );

    // A session on a user's behalf belongs to the identity, so only it and admins see the session and its logs. The
    // user is kept alongside: resolve uses their personal values and intersects their reach with the identity's.
    const owner = {
      userId: caller.type === ActorType.USER ? caller.id : null,
      identityId: caller.type === ActorType.IDENTITY ? caller.id : null,
      actorType: caller.type === ActorType.IDENTITY ? AgentVaultMemberType.MachineIdentity : AgentVaultMemberType.User,
      actorName,
      actorEmail,
      ...(onBehalfOfUser && {
        onBehalfOfUserId: onBehalfOfUser.user.id,
        onBehalfOfUserName:
          `${onBehalfOfUser.user.firstName ?? ""} ${onBehalfOfUser.user.lastName ?? ""}`.trim() ||
          (onBehalfOfUser.user.email ?? onBehalfOfUser.user.username),
        onBehalfOfUserEmail: onBehalfOfUser.user.email ?? null
      })
    };

    const { session, insertedInlineServices, insertedInlineSkills, inlineHookNamesById } =
      await agentVaultSessionDAL.transaction(async (tx) => {
        if (accessBundle || orderedServices.length) {
          await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.AgentVaultServiceNames(projectId)]);
          await assertNoBundleConflicts(tx);
          await assertNoServiceHostConflicts(tx);
        }
        const bundleId = accessBundle ? bundlesByName.get(accessBundle)!.id : undefined;
        const bundleServices = bundleId ? await agentVaultServiceDAL.findByAccessBundleId(bundleId, tx) : [];
        const githubServices = [...bundleServices, ...orderedServices.map(({ service }) => service)].filter(
          (service) => service.credentialType === AgentVaultCredentialType.GitHubApp
        );
        if (
          githubServices.length &&
          (onBehalfOf || githubServices.some((service) => !bundleServices.some(({ id }) => id === service.id)))
        ) {
          throw new BadRequestError({
            message: "GitHub services require an explicit grant on the session's access bundle."
          });
        }
        if (githubServices.length && bundleId) {
          // Grant revocation and bundle deletion take the bundle lock before touching grants or services.
          if (!(await agentVaultAccessBundleDAL.lockByIdInProject({ id: bundleId, projectId }, tx))) {
            throw new BadRequestError({ message: "The GitHub access bundle was removed. Try again." });
          }
          // Deletion takes only the service row lock. Either it sees this session or we see the service is gone.
          const locked = await agentVaultServiceDAL.lockByAccessBundleId(bundleId, tx);
          const serviceIds = new Set(locked.map(({ id }) => id));
          if (githubServices.some(({ id }) => !serviceIds.has(id))) {
            throw new BadRequestError({ message: "A GitHub service was removed from the access bundle. Try again." });
          }
        }
        const github = githubServices.length
          ? await agentVaultGitHubService.prepareSession({
              services: bundleServices,
              bundleId,
              projectId,
              orgId: ctx.org.id,
              actor: owner,
              requestedMs: ttlMs,
              tx
            })
          : undefined;
        const created = await agentVaultSessionDAL.createWithId(
          {
            id: sessionId,
            projectId,
            ...owner,
            label: label || null,
            tokenHash,
            expiresAt,
            encryptedSessionLogKey,
            ...github
          },
          tx
        );

        await agentVaultSessionAccessBundleDAL.insertMany(
          accessBundles.map((name, position) => ({
            sessionId: created.id,
            accessBundleId: bundlesByName.get(name)!.id,
            accessBundleName: name,
            position
          })),
          tx
        );

        if (orderedServices.length) {
          await agentVaultSessionServiceDAL.insertMany(
            orderedServices.map(({ service, position }) => ({
              sessionId: created.id,
              serviceId: service.id,
              position
            })),
            tx
          );
        }

        // Read in this transaction, so a hook deleted since the request arrived is a 404 rather than a failed key.
        const savedHooks = inlineHookNames.length
          ? await agentVaultHookDAL.findByNamesForService({ names: inlineHookNames, projectId }, tx)
          : [];
        const hooksByName = new Map(savedHooks.map((hook) => [hook.name.toLowerCase(), hook]));
        const inserted = await agentVaultSessionInlineServiceDAL.insertForSession(
          {
            sessionId: created.id,
            services: inlineServiceRows.map((row, index) => {
              const { hook } = preparedInlineServices[index];
              if (!hook) return { ...row, ...NO_SERVICE_HOOK };
              const saved = hooksByName.get(hook.name);
              if (!saved) throw hookNotFoundByName(hook.name);
              return { ...row, ...toServiceHookColumns(saved.id, hook) };
            })
          },
          tx
        );

        if (orderedSkills.length) {
          // Read again in the transaction, as listed services are: a skill deleted since the read above would otherwise
          // fail the insert on its foreign key as a 500.
          const current = new Set(
            (
              await agentVaultSkillDAL.findByNamesInProject(
                { projectId, names: orderedSkills.map(({ skill }) => skill.name) },
                tx
              )
            ).map((skill) => skill.id)
          );
          const gone = orderedSkills.find(({ skill }) => !current.has(skill.id));
          if (gone) {
            throw new BadRequestError({
              name: "SkillNotGranted",
              message: `You can't use a skill called '${gone.skill.name}'. Check the name, or ask an Agent Vault admin to grant you the skill or an access bundle that holds it.`
            });
          }
          try {
            await agentVaultSessionSkillDAL.insertMany(
              orderedSkills.map(({ skill, position }) => ({ sessionId: created.id, skillId: skill.id, position })),
              tx
            );
          } catch (error) {
            if (isForeignKeyViolation(error)) {
              throw new BadRequestError({
                name: "SkillNotGranted",
                message:
                  "A skill listed for this session was deleted while the session was being created. Create it again without that skill."
              });
            }
            throw error;
          }
        }
        const insertedSkills = await agentVaultSessionInlineSkillDAL.insertForSession(
          { sessionId: created.id, skills: inlineSkillRows },
          tx
        );

        await insertSessionMetadata({ orgId: ctx.org.id, sessionId: created.id, metadata }, tx);

        return {
          session: created,
          insertedInlineServices: inserted,
          insertedInlineSkills: insertedSkills,
          inlineHookNamesById: new Map(savedHooks.map((hook) => [hook.id, hook.name]))
        };
      });
    const sessionExpiresAt = session.githubDelegation
      ? await agentVaultGitHubService.issueSessionCredential(session, ctx.org.id)
      : session.expiresAt;
    const oauthVariables = await findInlineOauthVariableKeys(insertedInlineServices);
    const requestedTtlSeconds = ttlMs === null ? null : Math.floor(ttlMs / 1000);

    return {
      session: {
        id: session.id,
        label: session.label ?? null,
        metadata,
        expiresAt: sessionExpiresAt ?? null,
        createdAt: session.createdAt,
        accessBundle: accessBundle ? { id: bundlesByName.get(accessBundle)!.id, name: accessBundle } : null,
        services: [
          ...orderedServices.map(({ service, position }) => ({
            position,
            service: {
              id: service.id,
              name: service.name,
              type: service.type as AgentVaultServiceType,
              description: service.description ?? null,
              hostPattern: readHostPattern(service.type as AgentVaultServiceType, service.hostPattern),
              isInline: false as const
            }
          })),
          ...insertedInlineServices.map((row) => ({
            position: row.position,
            service: {
              ...toInlineServiceSummary(row, oauthVariables, canReadHooks ? inlineHookNamesById : undefined),
              isInline: true as const
            }
          }))
        ]
          .sort((a, b) => a.position - b.position)
          .map(({ service }): TAgentVaultSessionServiceSummary => service),
        skills: [
          ...orderedSkills.map(({ skill, position }) => ({
            position,
            skill: { id: skill.id, name: skill.name, description: skill.description, isInline: false as const }
          })),
          ...insertedInlineSkills.map((row) => ({ position: row.position, skill: toInlineSkillSummary(row) }))
        ]
          .sort((a, b) => a.position - b.position)
          .map(({ skill }): TAgentVaultSessionSkillSummary => skill)
      },
      token,
      ttlSeconds:
        session.githubDelegation && sessionExpiresAt
          ? Math.max(0, Math.floor((sessionExpiresAt.getTime() - Date.now()) / 1000))
          : requestedTtlSeconds,
      onBehalfOf: onBehalfOfUser
        ? { userId: onBehalfOfUser.user.id, username: onBehalfOfUser.user.username, email: onBehalfOfUser.user.email }
        : null
    };
  };

  const listSessions = async ({
    projectId,
    ctx,
    scope,
    statuses,
    sources,
    search,
    metadataFilter,
    limit,
    offset
  }: TListSessionsDTO) => {
    const reachability = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
    const { permission } = reachability;
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.Read,
      subject: ProjectPermissionSub.AgentVaultSessions
    });

    if (scope === AgentVaultSessionScope.All) {
      permission.assert({
        action: ProjectPermissionAgentVaultSessionActions.ReadAny,
        subject: ProjectPermissionSub.AgentVaultSessions
      });
    }

    const actor = scope === AgentVaultSessionScope.All ? undefined : requireSessionActor(ctx);
    const { sessions, totalCount } = await agentVaultSessionDAL.findForList({
      projectId,
      actor,
      statuses,
      sources,
      search,
      metadataFilter,
      limit,
      offset
    });

    return {
      sessions: await withServicesSkillsAndMetadata(sessions.map(toSessionView), reachability, permission),
      totalCount
    };
  };

  // A session you may not see reads exactly like one that does not exist.
  const findVisibleSession = async ({
    projectId,
    ctx,
    sessionId,
    reachesAnySession
  }: TGetSessionByIdDTO & { reachesAnySession: boolean }) => {
    const {
      sessions: [session]
    } = await agentVaultSessionDAL.findForList({
      projectId,
      sessionId,
      actor: reachesAnySession ? undefined : requireSessionActor(ctx),
      limit: 1,
      offset: 0
    });
    if (!session) throw new NotFoundError({ message: `Session with ID '${sessionId}' not found` });
    return session;
  };

  const getSessionById = async ({ projectId, ctx, sessionId }: TGetSessionByIdDTO) => {
    const reachability = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
    const { permission } = reachability;
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.Read,
      subject: ProjectPermissionSub.AgentVaultSessions
    });
    const reachesAnySession = permission.can({
      action: ProjectPermissionAgentVaultSessionActions.ReadAny,
      subject: ProjectPermissionSub.AgentVaultSessions
    });

    const row = await findVisibleSession({ projectId, ctx, sessionId, reachesAnySession });
    const [session] = await withServicesSkillsAndMetadata([toSessionView(row)], reachability, permission);
    return { session };
  };

  const revokeSession = async ({ projectId, ctx, sessionId }: TRevokeSessionDTO) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.Revoke,
      subject: ProjectPermissionSub.AgentVaultSessions
    });
    const reachesAnySession = permission.can({
      action: ProjectPermissionAgentVaultSessionActions.RevokeAny,
      subject: ProjectPermissionSub.AgentVaultSessions
    });

    const session = await findVisibleSession({ projectId, ctx, sessionId, reachesAnySession });

    const metadata = (await findSessionMetadata([session.id])).get(session.id) ?? {};

    // revokedNow lets the caller audit a real revocation without auditing a repeat. Revoking twice stays a
    // 200 with the original revokedAt, so the second caller is not the one who revoked it.
    if (session.revokedAt) {
      if (session.githubDelegation) await agentVaultGitHubService.revokeSessionCredential(session.id);
      return { session: { ...toSessionView(session), metadata }, revokedNow: false };
    }

    // The timestamp comes from the written row: a read-back could land on a replica that has not seen it.
    const revoked = await agentVaultSessionDAL.transaction(async (tx) => {
      const row = await agentVaultSessionDAL.revokeIfActive(session.id, new Date(), tx);
      if (row && session.githubDelegation) await agentVaultGitHubService.recordSessionRevocation(session.id, tx);
      // Revoked by this call or found already over, the session can't use its inline services' secrets or its inline
      // skills' files again.
      await agentVaultSessionInlineServiceDAL.deleteSecretsBySessionId(session.id, tx);
      await agentVaultSessionInlineSkillDAL.deleteFilesBySessionId(session.id, tx);
      return row;
    });

    // An MCP session's sign-in is deleted only once the revoke has committed, so the revoke is always recorded, and
    // outside the transaction, since deleting it sets this row's link to NULL, which would wait on the lock held there.
    // If the delete fails, resolve already refuses the revoked session and its next refresh is refused, which deletes
    // the sign-in then.
    if (revoked?.source === AgentVaultSessionSource.App) await markManagedMcpSessionsRevoked(keyStore, [revoked.id]);
    if (revoked?.source === AgentVaultSessionSource.App && revoked.oauthTokenSessionId && revoked.userId) {
      await sessionService.revokeSession({ id: revoked.oauthTokenSessionId, userId: revoked.userId }).catch((error) => {
        logger.warn(error, `Failed to end the app sign-in of a revoked Agent Vault session [sessionId=${session.id}]`);
      });
    }

    if (session.githubDelegation) await agentVaultGitHubService.revokeSessionCredential(session.id);
    if (revoked) {
      return {
        session: { ...toSessionView({ ...session, revokedAt: revoked.revokedAt ?? null }), metadata },
        revokedNow: true
      };
    }

    // Nothing was written: a concurrent revoke won, or the owner, the user it acts for or the MCP session's sign-in was
    // deleted, which already reads as revoked and is left untouched. Report the row as it is now, which the read above may not have seen.
    const current = await agentVaultSessionDAL.findByIdOnPrimary(session.id, projectId);
    return {
      session: {
        ...toSessionView(
          current
            ? {
                ...session,
                revokedAt: current.revokedAt ?? null,
                userId: current.userId ?? null,
                identityId: current.identityId ?? null,
                onBehalfOfUserId: current.onBehalfOfUserId ?? null,
                oauthTokenSessionId: current.oauthTokenSessionId ?? null,
                onBehalfOf: session.onBehalfOf && { ...session.onBehalfOf, id: current.onBehalfOfUserId ?? null }
              }
            : session
        ),
        metadata
      },
      revokedNow: false
    };
  };

  const updateSession = async ({ projectId, ctx, sessionId, label, metadata }: TUpdateSessionDTO) => {
    const reachability = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
    const { permission } = reachability;
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.Edit,
      subject: ProjectPermissionSub.AgentVaultSessions
    });
    const reachesAnySession = permission.can({
      action: ProjectPermissionAgentVaultSessionActions.EditAny,
      subject: ProjectPermissionSub.AgentVaultSessions
    });

    const session = await findVisibleSession({ projectId, ctx, sessionId, reachesAnySession });
    // The visible session can come from a replica that lags, so the owner check, the previous label and the previous
    // metadata come from the write itself, which holds the session's row lock until the metadata is written too.
    type TEditResult = {
      written: { previousLabel: string | null; isEditable: boolean } | undefined;
      metadataChanged: boolean;
      currentMetadata: TAgentVaultSessionMetadata;
    };
    const result = await agentVaultSessionDAL.transaction(async (tx): Promise<TEditResult> => {
      let written: TEditResult["written"];
      if (label === undefined) {
        written = await agentVaultSessionDAL.lockForEdit(session.id, projectId, tx);
      } else {
        const row = await agentVaultSessionDAL.updateLabel(session.id, projectId, label, tx);
        written = row && { previousLabel: row.previousLabel, isEditable: row.isUpdated };
      }
      if (!written?.isEditable) return { written, metadataChanged: false, currentMetadata: {} };

      const previousMetadata = (await findSessionMetadata([session.id], tx)).get(session.id) ?? {};
      if (!metadata || isSameSessionMetadata(previousMetadata, metadata)) {
        return { written, metadataChanged: false, currentMetadata: previousMetadata };
      }
      await resourceMetadataDAL.delete({ agentVaultSessionId: session.id }, tx);
      await insertSessionMetadata({ orgId: ctx.org.id, sessionId: session.id, metadata }, tx);
      return { written, metadataChanged: true, currentMetadata: metadata };
    });

    if (!result.written) throw new NotFoundError({ message: `Session with ID '${sessionId}' not found` });
    if (!result.written.isEditable) {
      throw new BadRequestError({
        message:
          "This session has ended: the user or machine identity that owned it or the user it was started on behalf of was deleted, or the app it was signed in from was disconnected. Its label and metadata can't be changed."
      });
    }

    const { previousLabel } = result.written;
    const currentLabel = label === undefined ? previousLabel : label;
    const [[view], llmUsageOf] = await Promise.all([
      withSessionServicesAndSkills([toSessionView({ ...session, label: currentLabel })], reachability, permission),
      findLlmUsage([session.id])
    ]);
    return {
      session: { ...view, metadata: result.currentMetadata, llmUsage: llmUsageOf(session.id) },
      previousLabel,
      isChanged: currentLabel !== previousLabel || result.metadataChanged
    };
  };

  return {
    mintSession,
    listSessions,
    getSessionById,
    revokeSession,
    updateSession
  };
};
