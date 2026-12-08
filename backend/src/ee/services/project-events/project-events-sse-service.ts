import { Readable } from "node:stream";

import { nanoid } from "nanoid";
import picomatch from "picomatch";

import { ProjectType } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { ProjectPermissionSecretEventActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, RateLimitError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";

import { TProjectEventsService } from "./project-events-service";
import {
  TSSEClient,
  TSSEEvent,
  TSSEPermissionCache,
  TSSERegisterEntry,
  TSSESubscribeOpts
} from "./project-events-sse-types";
import { ProjectEvents, TProjectEventPayload } from "./project-events-types";

const PERMISSION_REFRESH_INTERVAL = 60 * 1000; // 60 seconds
const HEARTBEAT_INTERVAL = 60 * 1000; // 60 seconds
const PING_INTERVAL = 15 * 1000; // 15 seconds
const MAX_CONNECTIONS_PER_PROJECT = 100;
const CONNECTION_TTL_SECONDS = KeyStoreTtls.ProjectSSEConnectionTtlSeconds;
// A client looping on a full project sends its next batch the moment its IP rate limit resets. Remembering the
// project is full lets this pod refuse that batch at once, instead of queuing every request on the project lock.
const FULL_PROJECT_CACHE_MS = 5 * 1000;
const PROJECT_LOCK_RETRY_COUNT = 10;

// Map mutation type to permission action
const MutationTypeToAction: Record<ProjectEvents, ProjectPermissionSecretEventActions> = {
  [ProjectEvents.SecretCreate]: ProjectPermissionSecretEventActions.SubscribeToCreationEvents,
  [ProjectEvents.SecretUpdate]: ProjectPermissionSecretEventActions.SubscribeToUpdateEvents,
  [ProjectEvents.SecretDelete]: ProjectPermissionSecretEventActions.SubscribeToDeleteEvents,
  [ProjectEvents.SecretImportMutation]: ProjectPermissionSecretEventActions.SubscribeToImportMutationEvents
};

const getBusEventToSubject = (type: ProjectEvents) => {
  if (
    [
      ProjectEvents.SecretCreate,
      ProjectEvents.SecretUpdate,
      ProjectEvents.SecretDelete,
      ProjectEvents.SecretImportMutation
    ].includes(type)
  ) {
    return ProjectPermissionSub.SecretEventSubscriptions;
  }
  throw new Error("Unknown project event type");
};

// SSE event serialization
function serializeSSEEvent(event: TSSEEvent): string {
  let payload = "";
  if (event.id) payload += `id: ${event.id}\n`;
  if (event.type) payload += `event: ${event.type}\n`;
  if (event.data) payload += `data: ${JSON.stringify(event.data)}\n`;
  return `${payload}\n`;
}

// SSE Headers
export const getSSEHeaders = () =>
  ({
    "Cache-Control": "no-cache",
    "Content-Type": "text/event-stream",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  }) as const;

type TProjectEventsSSEServiceFactoryDep = {
  projectEventsService: TProjectEventsService;
  secretsPermissionService: TSecretsPermissionService;
  actorContextService: TActorContextService;
  licenseService: TLicenseService;
  keyStore: TKeyStoreFactory;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "find">;
};

export const projectEventsSSEServiceFactory = ({
  projectEventsService,
  secretsPermissionService,
  actorContextService,
  licenseService,
  keyStore,
  projectEnvDAL
}: TProjectEventsSSEServiceFactoryDep) => {
  // Map: clientId -> { client, opts, permissionCache }
  const clients = new Map<
    string,
    {
      client: TSSEClient;
      opts: TSSESubscribeOpts;
      permissionCache: TSSEPermissionCache;
      send: (event: TSSEEvent) => void;
    }
  >();

  // Map: projectId -> time until which this pod refuses new subscriptions without checking the keystore
  const fullProjectsUntil = new Map<string, number>();

  const throwConnectionCapReached = (): never => {
    throw new RateLimitError({
      message: `You have reached your maximum concurrent event subscriptions for this project. Your project supports ${MAX_CONNECTIONS_PER_PROJECT} concurrent event subscriptions.`
    });
  };

  // Connection management functions for rate limiting
  const $registerConnection = async (projectId: string, connectionId: string): Promise<void> => {
    const set = KeyStorePrefixes.ProjectSSEConnectionsSet(projectId);
    const key = KeyStorePrefixes.ProjectSSEConnection(projectId, connectionId);
    await keyStore.setItemWithExpiry(key, CONNECTION_TTL_SECONDS, "1");
    await keyStore.listPush(set, connectionId);
  };

  const $refreshConnection = async (projectId: string, connectionId: string): Promise<void> => {
    const key = KeyStorePrefixes.ProjectSSEConnection(projectId, connectionId);
    await keyStore.setItemWithExpiry(key, CONNECTION_TTL_SECONDS, "1");
  };

  const $removeConnection = async (projectId: string, connectionId: string): Promise<void> => {
    try {
      const set = KeyStorePrefixes.ProjectSSEConnectionsSet(projectId);
      const key = KeyStorePrefixes.ProjectSSEConnection(projectId, connectionId);
      await keyStore.listRemove(set, 0, connectionId);
      await keyStore.deleteItem(key);
    } catch (error) {
      logger.error(error, "Failed to remove SSE connection from keystore");
    }
  };

  const getActiveConnectionsCountFromKeyStore = async (projectId: string): Promise<number> => {
    const set = KeyStorePrefixes.ProjectSSEConnectionsSet(projectId);
    const connections = await keyStore.listRange(set, 0, -1);

    if (connections.length === 0) {
      return 0;
    }

    // Check which connections are alive (have valid TTL keys)
    const keys = connections.map((c) => KeyStorePrefixes.ProjectSSEConnection(projectId, c));
    const values = await keyStore.getItems(keys);

    // Clean up stale connections (crashed servers - expired TTL keys)
    const staleConnections = connections.filter((_, i) => values[i] === null);
    for await (const staleConnection of staleConnections) {
      await keyStore.listRemove(set, 0, staleConnection);
    }

    return connections.length - staleConnections.length;
  };

  // Heartbeat interval to keep connections alive
  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    for (const [projectId, fullUntil] of fullProjectsUntil) {
      if (fullUntil <= now) fullProjectsUntil.delete(projectId);
    }

    for (const [clientId, { client, opts }] of clients) {
      if (!client.stream.closed) {
        void $refreshConnection(opts.projectId, clientId);
      }
    }
  }, HEARTBEAT_INTERVAL);

  const pingInterval = setInterval(() => {
    for (const [, el] of clients) {
      if (!el.client.stream.closed) {
        el.client.ping();
      }
    }
  }, PING_INTERVAL);

  /**
   * Fetch fresh permission from permission service
   */
  const fetchPermission = async (actor: TActorContext, projectId: string): Promise<TSSEPermissionCache> => {
    // Any project type is accepted. In Secret Manager projects folder grants apply, like every other secret check.
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });

    return {
      permission,
      fetchedAt: Date.now()
    };
  };

  /**
   * Validate that user has permission for all registered events
   * Throws ForbiddenError if any registration is not permitted
   */
  const validateRegisteredPermissions = async (
    permissionCache: TSSEPermissionCache,
    register: TSSERegisterEntry[],
    projectId: string
  ): Promise<void> => {
    const needsAllEnvCheck = register.some((r) => !r.conditions?.environmentSlug);
    const projectEnvironments = needsAllEnvCheck ? await projectEnvDAL.find({ projectId }) : [];

    for (const reg of register) {
      const permissionSubject = getBusEventToSubject(reg.event);
      const action = MutationTypeToAction[reg.event];

      // Use registration's conditions for permission check
      const subjectFields = {
        environment: reg.conditions?.environmentSlug ?? "",
        secretPath: reg.conditions?.secretPath ?? "/"
      };

      permissionCache.permission.assert({ action, subject: permissionSubject, fields: subjectFields });

      // When no environmentSlug is specified, verify the user has the action
      // access in ALL project environments to check the SSE events
      if (!reg.conditions?.environmentSlug) {
        const secretPath = reg.conditions?.secretPath ?? "/";
        for (const env of projectEnvironments) {
          permissionCache.permission.assert({
            action,
            subject: permissionSubject,
            fields: { environment: env.slug, secretPath }
          });
        }
      }
    }
  };

  /**
   * Refresh permission for a client
   * Also re-validates registered permissions - closes connection if revoked
   */
  const $refreshPermission = async (clientId: string): Promise<void> => {
    const entry = clients.get(clientId);
    if (!entry) return;

    try {
      // Fresh context per refresh since the domains cache a permission for as long as its context lives. Also rechecks
      // the org's sign-in policy, so a session it no longer allows loses the stream.
      const actor = await actorContextService.forSession({
        principal: entry.opts.actor.principal,
        orgId: entry.opts.actor.org.id
      });
      const newPermissionCache = await fetchPermission(actor, entry.opts.projectId);

      // Re-validate registered permissions with refreshed permissions
      await validateRegisteredPermissions(newPermissionCache, entry.opts.register, entry.opts.projectId);

      entry.permissionCache = newPermissionCache;
    } catch (error) {
      logger.error(error, "Failed to refresh SSE client permission or permission revoked");
      entry.send({ type: "error", data: { message: "Permission denied or refresh failed" } });
      entry.client.unsubscribe();
      entry.client.close();
      clients.delete(clientId);
    }
  };

  // Permission refresh interval
  const refreshInterval = setInterval(() => {
    for (const [clientId, entry] of clients) {
      if (!entry.client.stream.closed) {
        void $refreshPermission(clientId);
      }
    }
  }, PERMISSION_REFRESH_INTERVAL);

  /**
   * Check if client has permission to receive this event based on registrations
   * This is called for each incoming event - returns boolean, does not throw
   */
  const $canReceiveEvent = (
    permissionCache: TSSEPermissionCache,
    payload: TProjectEventPayload,
    register: TSSERegisterEntry[]
  ): boolean => {
    // Find matching registration for this event type
    const matchingRegistrations = register.filter((r) => r.event === payload.type);
    if (matchingRegistrations.length === 0) {
      return false;
    }

    return matchingRegistrations.some((reg) => {
      // If conditions specified, check they match
      if (reg.conditions?.environmentSlug && payload.environment !== reg.conditions.environmentSlug) {
        return false;
      }
      if (
        reg.conditions?.secretPath &&
        !picomatch.isMatch(payload.secretPath, reg.conditions.secretPath, { strictSlashes: false })
      ) {
        return false;
      }

      // Check permission using CASL against the actual event's environment/path
      const action = MutationTypeToAction[payload.type];
      const subjectFields = {
        environment: payload.environment,
        secretPath: payload.secretPath
      };

      return permissionCache.permission.can({
        action,
        subject: ProjectPermissionSub.SecretEventSubscriptions,
        fields: subjectFields
      });
    });
  };

  /**
   * Subscribe a client to receive secret mutation events
   * Returns the SSE client for the router to use
   */
  const subscribe = async (opts: TSSESubscribeOpts): Promise<TSSEClient> => {
    const id = `sse-${nanoid()}`;

    // Fetch initial permission (throws if not authorized)
    const permissionCache = await fetchPermission(opts.actor, opts.projectId);

    // Validate user has permission for all registered events (throws ForbiddenError if not)
    await validateRegisteredPermissions(permissionCache, opts.register, opts.projectId);

    const plan = await licenseService.getPlan(opts.actor.org.id);
    if (!plan.has(PlanFeature.EventSubscriptions)) {
      throw new BadRequestError({
        message: "Event subscriptions are not available on your current plan. Please upgrade to access this feature."
      });
    }

    const fullUntil = fullProjectsUntil.get(opts.projectId);
    if (fullUntil !== undefined && fullUntil > Date.now()) {
      throwConnectionCapReached();
    }

    const lock = await keyStore
      .acquireLock([KeyStorePrefixes.ProjectSSEConnectionsLockoutKey(opts.projectId)], 5000, {
        retryCount: PROJECT_LOCK_RETRY_COUNT,
        retryDelay: 200,
        retryJitter: 50
      })
      .catch(() => {
        throw new RateLimitError({
          message: "Too many event subscriptions are being opened for this project at once. Please try again shortly."
        });
      });
    try {
      const activeCount = await getActiveConnectionsCountFromKeyStore(opts.projectId);
      if (activeCount >= MAX_CONNECTIONS_PER_PROJECT) {
        fullProjectsUntil.set(opts.projectId, Date.now() + FULL_PROJECT_CACHE_MS);
        throwConnectionCapReached();
      }

      // Register connection in keystore
      await $registerConnection(opts.projectId, id);
    } finally {
      await lock.release();
    }

    // Create the readable stream
    const stream = new Readable({ objectMode: true, read: () => {} });

    const send = (event: TSSEEvent) => {
      const chunk = serializeSSEEvent(event);
      if (!stream.push(chunk)) {
        logger.debug("SSE backpressure detected: event dropped");
        stream.destroy(new Error("Client too slow / Buffer overflow"));
      }
    };

    const ping = () => {
      send({ type: "ping" });
    };

    const close = () => {
      if (stream.closed) return;
      stream.push(null);
      stream.destroy();
    };

    // Subscribe to secret mutations and filter for this client
    const unsubscribe = projectEventsService.subscribe(async (payload) => {
      const currentEntry = clients.get(id);
      if (!currentEntry) return;

      // Filter by projectId first
      if (payload.projectId !== opts.projectId) return;

      // Check permission and registered events/conditions
      if (!$canReceiveEvent(currentEntry.permissionCache, payload, opts.register)) {
        return;
      }

      const payloadFormattedData = {
        projectType: ProjectType.SecretManager,
        data: { eventType: payload.type, payload: {} }
      };
      if (payload.type === ProjectEvents.SecretImportMutation) {
        payloadFormattedData.data.payload = {
          environment: payload.environment,
          secretPath: payload.secretPath
        };
      } else if (
        payload.type === ProjectEvents.SecretCreate ||
        payload.type === ProjectEvents.SecretUpdate ||
        payload.type === ProjectEvents.SecretDelete
      ) {
        payloadFormattedData.data.payload = payload.secretKeys.map((key) => ({
          environment: payload.environment,
          secretPath: payload.secretPath,
          secretKey: key
        }));
      }

      // Send event to client
      currentEntry.send({
        id: Date.now().toString(),
        type: payload.type,
        data: payloadFormattedData
      });
    });

    const client: TSSEClient = {
      id,
      stream,
      projectId: opts.projectId,
      actorId: opts.actor.principal.id,
      ping,
      close,
      unsubscribe
    };

    // Store client with its opts and permission cache
    const entry = { client, opts, permissionCache, send };
    clients.set(id, entry);

    // Cleanup function that's safe to call multiple times
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clients.delete(id);
      // A slot just freed up, so stop refusing this project from the cache.
      fullProjectsUntil.delete(opts.projectId);

      try {
        unsubscribe();
      } catch (err) {
        logger.error(err, "Failed to unsubscribe from project events");
      }

      void $removeConnection(opts.projectId, id).catch((err) =>
        logger.error(err, "Failed to remove connection from keystore")
      );

      stream.removeAllListeners();
      if (!stream.destroyed) {
        stream.destroy();
      }
    };

    // Handle stream errors - ensure cleanup even if "close" doesn't fire
    stream.on("error", (error: Error) => {
      if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
        logger.error(error, "SSE stream error");
      }
      cleanup();
    });

    // Clean up on stream close
    stream.on("close", () => {
      cleanup();
    });

    return client;
  };

  /**
   * Close all connections and clean up
   */
  const close = async () => {
    clearInterval(heartbeatInterval);
    clearInterval(pingInterval);
    clearInterval(refreshInterval);

    // Clean up keystore connections
    const cleanupPromises: Promise<void>[] = [];
    for (const [clientId, { client, opts }] of clients) {
      client.close();
      cleanupPromises.push($removeConnection(opts.projectId, clientId));
    }
    await Promise.all(cleanupPromises);

    clients.clear();
    fullProjectsUntil.clear();
  };

  /**
   * Get count of active connections for a project/actor
   */
  const getActiveConnectionsCount = (projectId: string, actorId: string): number => {
    let count = 0;
    for (const [, { client }] of clients) {
      if (client.projectId === projectId && client.actorId === actorId) {
        count += 1;
      }
    }
    return count;
  };

  return {
    subscribe,
    close,
    getActiveConnectionsCount,
    getSSEHeaders
  };
};

export type TProjectEventsSSEService = ReturnType<typeof projectEventsSSEServiceFactory>;
