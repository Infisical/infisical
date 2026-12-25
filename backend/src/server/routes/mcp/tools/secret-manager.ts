import { z } from "zod";

import {
  ProjectType,
  SecretType,
  TDynamicSecretLeases,
  TDynamicSecrets,
  TSecretApprovalRequests
} from "@app/db/schemas";
import { AuditLogFilter } from "@app/domains/domains";
import { EventType, SecretApprovalEvent } from "@app/ee/services/audit-log/audit-log-types";
import { DynamicSecretLeaseStatus } from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-types";
import { DynamicSecretUsernameTemplateSchema } from "@app/ee/services/dynamic-secret/dynamic-secret-fns";
import { DynamicSecretStatus, TUpdateDynamicSecretDTO } from "@app/ee/services/dynamic-secret/dynamic-secret-types";
import { DynamicSecretProviders, DynamicSecretProviderSchema } from "@app/ee/services/dynamic-secret/providers/models";
import { STALE_SECRET_THRESHOLD_DAYS } from "@app/ee/services/insights/insights-fns";
import { SECRET_READ_ACTIVITY_WINDOW_DAYS } from "@app/ee/services/secret-read-activity/secret-read-activity-fns";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { AUDIT_LOGS, ENVIRONMENTS, FOLDERS, PROJECTS, RAW_SECRETS, SECRET_IMPORTS } from "@app/lib/api-docs";
import { ActorType } from "@app/lib/auth/actor-types";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { AUDIT_LOG_SENSITIVE_VALUE } from "@app/lib/config/const";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { canonicalizeSecretPath, getLastMidnightDateISO, prefixWithSlash, removeTrailingSlash } from "@app/lib/fn";
import { ms } from "@app/lib/ms";
import { isValidFolderName } from "@app/lib/validator";
import { BaseSecretNameSchema, GenericResourceNameSchema, SecretNameSchema, slugSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { countReturnedSecrets, secretImportSearchSlot } from "@app/server/plugins/secrets-org-budget";
import { SOFT_DELETE_GRACE_DAYS } from "@app/services/project-env/project-env-queue";
import { ResourceMetadataNonEncryptionSchema } from "@app/services/resource-metadata/resource-metadata-schema";
import {
  PersonalOverridesBehavior,
  SecretImportReferencesBehavior,
  SecretProtectionType
} from "@app/services/secret/secret-types";
import { PostHogEventTypes, TSecretModifiedEvent } from "@app/services/telemetry/telemetry-types";

import { ProjectIdSchema, TMcpToolContext } from "../mcp-tool-fns";

// Lookups accept what the REST routes accept, so secrets and environments named before today's rules stay reachable.
const EnvironmentSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe("The environment slug, from secrets-management.list-projects.");
// BaseSecretNameSchema already bounds a key to its 500-character column.
const SecretLookupNameSchema = BaseSecretNameSchema;
const NewSecretNameSchema = SecretLookupNameSchema.pipe(SecretNameSchema);
const PathSchema = z
  .string()
  .trim()
  .max(1024)
  .default("/")
  .transform(canonicalizeSecretPath)
  .describe(
    "The folder path. / is the root folder, which every environment has, and every other folder, such as /app/database, sits under it."
  );
const SecretValueSchema = z.string().transform((val) => (val.at(-1) === "\n" ? `${val.trim()}\n` : val.trim()));
const SecretCommentSchema = z.string().trim().max(10_000);
const SecretTypeSchema = z
  .nativeEnum(SecretType)
  .default(SecretType.Shared)
  .describe(
    "shared is the secret everyone with access uses. personal is your own value for the shared secret with the same name, which only you can see."
  );

const SourcePathSchema = z.string().trim().min(1).max(1000).transform(canonicalizeSecretPath);
const EnvironmentNameSchema = z.string().trim().min(1).max(255);
const NewEnvironmentSlugSchema = slugSchema({ max: 64, field: "Environment slug" });
const PositionSchema = z.number().int().min(1);
const SecretImportIdSchema = z.string().trim().uuid();
const AUDIT_LOG_EVENT_TYPES = new Set<string>(Object.values(EventType));

const SecretLocationSchema = z.object({
  projectId: ProjectIdSchema,
  environmentSlug: EnvironmentSlugSchema,
  secretPath: PathSchema
});

const DynamicSecretNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .toLowerCase()
  .describe("The dynamic secret's name, from secrets-management.list-dynamic-secrets.");
const NewDynamicSecretNameSchema = slugSchema({ max: 64, field: "Name" });
const DynamicSecretLeaseIdSchema = z
  .string()
  .trim()
  .uuid()
  .describe(
    "The lease ID, from secrets-management.create-dynamic-secret-lease or secrets-management.list-dynamic-secret-leases."
  );
// The bounds the REST routes put on every dynamic secret and lease TTL. ms() returns undefined for a string it can't
// read, which fails both comparisons, but throws on an empty one, so the length checks have to pass first.
const TtlSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .pipe(
    z.string().refine((ttl) => ms(ttl) >= ms("1m") && ms(ttl) <= ms("10y"), {
      message: "Use a duration from 1m to 10y, such as 30m, 12h or 7d."
    })
  );
// The REST routes take any number of entries, but limiting them there would refuse requests they accept today.
const DynamicSecretMetadataSchema = ResourceMetadataNonEncryptionSchema.max(50, {
  message: "A dynamic secret can have at most 50 metadata entries."
});
// Each provider takes different inputs. Typing them all here would add every provider's fields to every client's tool
// list, so the type and inputs are checked against the provider's own schema instead.
const DynamicSecretProviderInputSchema = z
  .object({
    type: z.nativeEnum(DynamicSecretProviders).describe("The kind of dynamic secret, such as sql-database or aws-iam."),
    inputs: z
      .record(z.unknown())
      .describe(
        "The provider's settings, such as a database's host, port and admin credentials. They are the provider's inputs in https://infisical.com/docs/api-reference/endpoints/dynamic-secrets/create, and a missing or invalid field is named in the error. To reach a private database through a gateway or gateway pool, set gatewayId or gatewayPoolId; ask the user for the ID."
      )
  })
  .pipe(DynamicSecretProviderSchema);

type TEnvironment = { id: string; name: string; slug: string; position: number };

type TSecretImport = {
  id: string;
  importPath: string;
  position: number;
  isReplication?: boolean | null;
  importEnv: { slug: string; projectId: string };
};

const $toEnvironmentOutput = ({ id, name, slug, position }: TEnvironment) => ({ id, name, slug, position });

const $toSecretImportOutput = ({ id, importEnv, importPath, position, isReplication }: TSecretImport) => ({
  id,
  sourceProjectId: importEnv.projectId,
  sourceEnvironmentSlug: importEnv.slug,
  sourceSecretPath: importPath,
  position,
  isReplication: Boolean(isReplication)
});

// statusDetails is left out: when deletion fails it holds the provider's raw error text, which can carry connection
// details, and secrets-management.list-dynamic-secrets is open to Describe Only connections. Only the list has metadata to return: the
// create and update services don't load it.
const $toDynamicSecretOutput = ({
  id,
  name,
  type,
  defaultTTL,
  maxTTL,
  usernameTemplate,
  metadata,
  status,
  createdAt,
  updatedAt
}: Pick<
  TDynamicSecrets,
  "id" | "name" | "type" | "defaultTTL" | "maxTTL" | "usernameTemplate" | "status" | "createdAt" | "updatedAt"
> & { metadata?: { key: string; value: string }[] }) => ({
  id,
  name,
  provider: type,
  defaultTTL,
  maxTTL,
  usernameTemplate,
  metadata: metadata?.map(({ key, value }) => ({ key, value })),
  status,
  createdAt,
  updatedAt
});

const $toDynamicSecretLeaseOutput = ({
  id,
  externalEntityId,
  expireAt,
  status,
  statusDetails,
  createdAt
}: Pick<TDynamicSecretLeases, "id" | "externalEntityId" | "expireAt" | "status" | "statusDetails" | "createdAt">) => ({
  id,
  externalEntityId,
  expireAt,
  status,
  statusDetails,
  createdAt
});

const $leaseTtlForEvent = (expireAt: Date) => `${Math.round((new Date(expireAt).getTime() - Date.now()) / 1000)}s`;

type TRawSecret = {
  id: string;
  secretKey: string;
  type: string;
  secretValue?: string;
  secretValueHidden?: boolean;
  secretComment?: string;
  secretPath?: string;
  version: number;
};

type TSecretLocation = z.output<typeof SecretLocationSchema> & { secretName: string };

// Each tool does what the REST route behind it does: the same service call, audit log and read tracking, with the
// audit log marked as coming from MCP.
export const registerSecretManagerTools = ({
  server,
  req,
  scopes,
  actor,
  auditLogInfo,
  sendEvent,
  registerTool
}: TMcpToolContext) => {
  // Describe Only grants names and metadata; values also need the user's consent to secrets:read.
  const canReadSecretValues = scopes.includes(OauthScope.SecretsRead);

  // The service never masks the user's own personal secrets, so a connection without secrets:read is masked here.
  const $toSecretOutput = ({
    id,
    secretKey,
    type,
    secretValue,
    secretValueHidden,
    secretComment,
    secretPath,
    version
  }: TRawSecret) => ({
    id,
    secretKey,
    type,
    ...(secretValueHidden || !canReadSecretValues ? { secretValueHidden: true } : { secretValue }),
    secretComment,
    secretPath,
    version
  });

  // The services behind secrets-management.list-projects and secrets-management.list-folders check membership but no ability, so the scopes never narrow
  // them. Without this a write-only connection could list what it was not allowed to see.
  const $assertCanSeeProjectContents = () => {
    if (!canReadSecretValues && !scopes.includes(OauthScope.SecretsDescribe)) {
      throw new ForbiddenRequestError({
        message:
          "This connection wasn't granted access to see projects and folders. Reconnect and choose Describe Only, Read Only or Full Access."
      });
    }
  };

  // The service lets users manage their own personal secrets with describe access alone, which Describe Only and Read
  // Only connections are granted, so only the scope stops those connections from changing them.
  const $assertCanWritePersonalSecret = (type: SecretType) => {
    if (type === SecretType.Personal && !scopes.includes(OauthScope.SecretsWrite)) {
      throw new ForbiddenRequestError({
        message: "This connection wasn't granted access to change personal secrets. Reconnect and choose Full Access."
      });
    }
  };

  // The services look a dynamic secret up before checking the caller's permission, so without this a connection
  // without Full Access could tell an existing name from a missing one by the error it gets back.
  const $assertCanManageDynamicSecrets = () => {
    if (!scopes.includes(OauthScope.SecretsWrite)) {
      throw new ForbiddenRequestError({
        message:
          "This connection wasn't granted access to manage dynamic secrets and their leases. Reconnect and choose Full Access."
      });
    }
  };

  // The product analytics event the tool's REST route sends.
  const $sendSecretsEvent = (
    event: TSecretModifiedEvent["event"],
    { projectId, environmentSlug, secretPath }: z.output<typeof SecretLocationSchema>,
    numberOfSecrets = 1
  ) =>
    sendEvent({
      event,
      distinctId: getTelemetryDistinctId(req),
      organizationId: req.actor.orgId,
      properties: {
        numberOfSecrets,
        projectId,
        environment: environmentSlug,
        secretPath,
        ...auditLogInfo,
        actorType: req.actor.type
      }
    });

  const $submittedForApproval = async (
    approval: Pick<TSecretApprovalRequests, "id" | "slug" | "status" | "committerUserId">,
    { projectId, environmentSlug, secretPath, secretName }: TSecretLocation,
    eventType: SecretApprovalEvent
  ) => {
    await server.services.auditLog.createAuditLog({
      ...auditLogInfo,
      projectId,
      event: {
        type: EventType.SECRET_APPROVAL_REQUEST,
        metadata: {
          committedBy: approval.committerUserId,
          secretApprovalRequestId: approval.id,
          secretApprovalRequestSlug: approval.slug,
          secretPath,
          environment: environmentSlug,
          secretKey: secretName,
          eventType
        }
      }
    });

    return {
      approval: { id: approval.id, slug: approval.slug, status: approval.status },
      message: `${secretPath} in ${environmentSlug} has a secret change policy, so the change was submitted for approval. It applies once the request is approved and merged.`
    };
  };

  const $appliedSecretWrite = async (
    type: EventType.CREATE_SECRET | EventType.UPDATE_SECRET,
    { projectId, environmentSlug, secretPath, secretName }: TSecretLocation,
    secret: { id: string; secretKey: string; version: number; tags?: { name: string }[] }
  ) => {
    await server.services.auditLog.createAuditLog({
      ...auditLogInfo,
      projectId,
      event: {
        type,
        metadata: {
          environment: environmentSlug,
          secretPath,
          secretId: secret.id,
          secretKey: secretName,
          secretVersion: secret.version,
          secretTags: secret.tags?.map((tag) => tag.name)
        }
      }
    });

    return { id: secret.id, secretKey: secret.secretKey, version: secret.version };
  };

  const $getEnvironmentId = async (projectId: string, environmentSlug: string) => {
    const environment = await server.services.projectEnv.getEnvironmentBySlug({
      ...actor,
      projectId,
      slug: environmentSlug
    });
    return environment.id;
  };

  // The dynamic secret services look the project up again by this slug, so the tools record the project ID they return:
  // if the slug moves to another project in between, the event names the project that was changed.
  const $getProjectSlug = async (projectId: string) => {
    const project = await server.services.projectManagement.getProject({ ...actor, filter: { projectId } });
    return project.slug;
  };

  registerTool(
    "secrets-management.list-projects",
    {
      description: "List the Secrets Management projects you can access, with their environments.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true }
    },
    async () => {
      $assertCanSeeProjectContents();
      const { projects } = await server.services.projectManagement.listProjects({
        ...actor,
        includeRoles: false,
        type: ProjectType.SecretManager
      });

      return projects.map(({ id, name, slug, description, environments }) => ({
        id,
        name,
        slug,
        description,
        environments: environments.map((env) => ({ name: env.name, slug: env.slug }))
      }));
    }
  );

  registerTool(
    "secrets-management.create-project",
    {
      description: "Create a Secrets Management project with the default environments.",
      inputSchema: z.object({
        projectName: GenericResourceNameSchema.describe(PROJECTS.CREATE.projectName),
        description: z.string().trim().max(256).optional().describe(PROJECTS.CREATE.projectDescription),
        slug: slugSchema({ max: 64, field: "Project slug" }).optional().describe(PROJECTS.CREATE.slug)
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ projectName, description, slug }) => {
      const project = await server.services.project.createProject({
        ...actor,
        projectName,
        projectDescription: description,
        slug,
        type: ProjectType.SecretManager
      });

      await sendEvent({
        event: PostHogEventTypes.ProjectCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          orgId: project.orgId,
          name: project.name,
          projectType: ProjectType.SecretManager,
          ...auditLogInfo
        }
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        orgId: req.actor.orgId,
        projectId: project.id,
        event: {
          type: EventType.CREATE_PROJECT,
          metadata: { name: project.name, slug: project.slug, type: ProjectType.SecretManager }
        }
      });

      return { id: project.id, name: project.name, slug: project.slug };
    }
  );

  registerTool(
    "secrets-management.create-environment",
    {
      description: "Create an environment in a project.",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        name: EnvironmentNameSchema.describe(ENVIRONMENTS.CREATE.name),
        slug: NewEnvironmentSlugSchema.describe(ENVIRONMENTS.CREATE.slug),
        position: PositionSchema.optional().describe(
          `${ENVIRONMENTS.CREATE.position} secrets-management.list-projects lists each project's environments in position order.`
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ projectId, name, slug, position }) => {
      const environment = await server.services.projectEnv.createEnvironment({
        ...actor,
        projectId,
        name,
        slug,
        position
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_ENVIRONMENT,
          metadata: { name: environment.name, slug: environment.slug }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.EnvironmentCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { projectId, environmentName: environment.name, environmentSlug: environment.slug }
      });

      return $toEnvironmentOutput(environment);
    }
  );

  registerTool(
    "secrets-management.update-environment",
    {
      description:
        "Rename an environment, change its slug, or change its position. Anything that refers to the old slug, such as secret references and CLI commands, stops working.",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        environmentSlug: EnvironmentSlugSchema.describe(
          "The slug of the environment to update, from secrets-management.list-projects."
        ),
        name: EnvironmentNameSchema.optional().describe(ENVIRONMENTS.UPDATE.name),
        newEnvironmentSlug: NewEnvironmentSlugSchema.optional().describe(ENVIRONMENTS.UPDATE.slug),
        position: PositionSchema.optional().describe(
          `${ENVIRONMENTS.UPDATE.position} secrets-management.list-projects lists each project's environments in position order.`
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({ projectId, environmentSlug, name, newEnvironmentSlug, position }) => {
      const { environment, old } = await server.services.projectEnv.updateEnvironment({
        ...actor,
        projectId,
        id: await $getEnvironmentId(projectId, environmentSlug),
        name,
        slug: newEnvironmentSlug,
        position
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.UPDATE_ENVIRONMENT,
          metadata: {
            oldName: old.name,
            oldSlug: old.slug,
            oldPos: old.position,
            newName: environment.name,
            newSlug: environment.slug,
            newPos: environment.position
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.EnvironmentUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { projectId, environmentId: environment.id }
      });

      return $toEnvironmentOutput(environment);
    }
  );

  registerTool(
    "secrets-management.delete-environment",
    {
      description: `Delete an environment with every folder and secret in it. It can be restored from the project's settings within ${SOFT_DELETE_GRACE_DAYS} days.`,
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        environmentSlug: EnvironmentSlugSchema.describe(
          "The slug of the environment to delete, from secrets-management.list-projects."
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({ projectId, environmentSlug }) => {
      const environment = await server.services.projectEnv.deleteEnvironment({
        ...actor,
        projectId,
        id: await $getEnvironmentId(projectId, environmentSlug)
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_ENVIRONMENT,
          metadata: { slug: environment.slug, name: environment.name, hardDelete: false }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.EnvironmentDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { projectId, environmentId: environment.id }
      });

      return { id: environment.id, slug: environment.slug, deleted: true };
    }
  );

  registerTool(
    "secrets-management.list-folders",
    {
      description: "List the folders in a folder.",
      inputSchema: SecretLocationSchema.extend({
        recursive: z.boolean().default(false).describe(FOLDERS.LIST.recursive)
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, environmentSlug, secretPath, recursive }) => {
      $assertCanSeeProjectContents();
      const folders = await server.services.folder.getFolders({
        ...actor,
        projectId,
        environment: environmentSlug,
        path: secretPath,
        recursive
      });

      // The other tools take a path, not an ID. A recursive listing gives each folder's path below secretPath; a flat one
      // gives only its name.
      return folders.map((folder) => {
        const pathBelow = "relativePath" in folder ? folder.relativePath : `/${folder.name}`;
        return {
          id: folder.id,
          name: folder.name,
          description: folder.description,
          path: secretPath === "/" ? pathBelow : `${secretPath}${pathBelow}`
        };
      });
    }
  );

  registerTool(
    "secrets-management.create-folder",
    {
      description: "Create a folder.",
      inputSchema: SecretLocationSchema.extend({
        secretPath: PathSchema.describe("The folder to create it in, such as / or /app."),
        name: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .refine(isValidFolderName, "Folder names can only contain letters, numbers, dashes and underscores.")
          .describe(FOLDERS.CREATE.name),
        description: z.string().trim().max(256).optional().describe(FOLDERS.CREATE.description)
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ projectId, environmentSlug, secretPath, name, description }) => {
      const folder = await server.services.folder.createFolder({
        ...actor,
        projectId,
        environment: environmentSlug,
        path: secretPath,
        name,
        description
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_FOLDER,
          metadata: {
            environment: environmentSlug,
            folderId: folder.id,
            folderName: folder.name,
            folderPath: secretPath,
            ...(description ? { description } : {})
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.SecretFolderCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { projectId, environment: environmentSlug, folderPath: secretPath, folderId: folder.id }
      });

      return { id: folder.id, name: folder.name };
    }
  );

  registerTool(
    "secrets-management.list-secrets",
    {
      description: canReadSecretValues
        ? "List the secrets in a folder, with their values where you have permission to read them."
        : "List the secret names in a folder. Values are hidden because this connection was not granted secrets:read.",
      inputSchema: SecretLocationSchema.extend({
        recursive: z.boolean().default(false).describe(RAW_SECRETS.LIST.recursive),
        expandSecretReferences: z.boolean().default(true).describe(RAW_SECRETS.LIST.expand),
        includeImports: z.boolean().default(true).describe(RAW_SECRETS.LIST.includeImports),
        includePersonalOverrides: z.boolean().default(false).describe(RAW_SECRETS.LIST.includePersonalOverrides)
      }),
      annotations: { readOnlyHint: true }
    },
    async ({
      projectId,
      environmentSlug,
      secretPath,
      recursive,
      expandSecretReferences,
      includeImports,
      includePersonalOverrides
    }) => {
      // References expanded with the reader's own overrides are credited to the secrets they resolved to.
      const referencedSecretIds: string[] = [];
      const orgBudget = server.secretsOrgBudget(req);
      const readSlot = server.secretReadSlot(req);
      const { secrets, imports, etag, notModified } = await server.services.secret.getSecretsRaw({
        ...actor,
        onSecretReferenced: (secretId) => referencedSecretIds.push(secretId),
        projectId,
        environment: environmentSlug,
        path: secretPath,
        recursive,
        expandSecretReferences,
        includeImports,
        viewSecretValue: canReadSecretValues,
        // A secret whose value the user can't read comes back with its value hidden instead of failing the whole list.
        throwOnMissingReadValuePermission: false,
        personalOverridesBehavior: includePersonalOverrides
          ? PersonalOverridesBehavior.Priority
          : PersonalOverridesBehavior.NeverInclude,
        expandPersonalOverrides: includePersonalOverrides,
        secretImportReferencesBehavior: SecretImportReferencesBehavior.Relative,
        secretReadSlot: async (work, opts) => {
          await orgBudget.check();
          return readSlot(work, opts);
        }
      });
      orgBudget.charge(countReturnedSecrets({ secrets, imports }));

      if (canReadSecretValues) {
        void server.services.secretReadActivity.recordBulkRead({
          actor: req.actor.type,
          actorId: req.actor.id,
          projectId,
          environment: environmentSlug,
          secretPath,
          recursive,
          isFiltered: false,
          includeImports,
          expandSecretReferences,
          includesPersonalOverrides: includePersonalOverrides,
          notModified,
          etag,
          secrets,
          imports,
          referencedSecretIds: includePersonalOverrides && expandSecretReferences ? referencedSecretIds : undefined
        });
      }

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_SECRETS,
          metadata: { environment: environmentSlug, secretPath, numberOfSecrets: secrets.length }
        }
      });

      await $sendSecretsEvent(
        PostHogEventTypes.SecretPulled,
        { projectId, environmentSlug, secretPath },
        secrets.length
      );

      return {
        secrets: secrets.map($toSecretOutput),
        imports: imports?.map((secretImport) => ({
          environment: secretImport.environment,
          secretPath: secretImport.secretPath,
          secrets: secretImport.secrets.map($toSecretOutput)
        }))
      };
    }
  );

  registerTool(
    "secrets-management.get-secret",
    {
      description: canReadSecretValues
        ? "Get a secret by name, with its value if you have permission to read it."
        : "Get a secret by name, without its value, because this connection was not granted secrets:read.",
      inputSchema: SecretLocationSchema.extend({
        secretName: SecretLookupNameSchema.describe(RAW_SECRETS.GET.secretName),
        expandSecretReferences: z.boolean().default(true).describe(RAW_SECRETS.GET.expand),
        includeImports: z.boolean().default(true).describe(RAW_SECRETS.GET.includeImports),
        type: SecretTypeSchema
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, environmentSlug, secretPath, secretName, expandSecretReferences, includeImports, type }) => {
      const referencedSecretIds: string[] = [];
      const secret = await server.services.secret.getSecretByNameRaw({
        ...actor,
        onSecretReferenced: (secretId) => referencedSecretIds.push(secretId),
        projectId,
        environment: environmentSlug,
        path: secretPath,
        secretName,
        type,
        expandSecretReferences,
        expandPersonalOverrides: true,
        includeImports,
        viewSecretValue: canReadSecretValues,
        secretReadSlot: secretImportSearchSlot(server.secretsOrgBudget(req), server.secretReadSlot(req))
      });

      if (canReadSecretValues) {
        // A personal secret expands through the reader's own overrides, so the secrets its references resolved to are
        // credited in place of matching references by key.
        const usesOverrides = type === SecretType.Personal && expandSecretReferences;
        void server.services.secretReadActivity.recordRead({
          actor: req.actor.type,
          actorId: req.actor.id,
          projectId,
          secretIds: usesOverrides ? [secret.id, ...referencedSecretIds] : [secret.id],
          referencesExpanded: usesOverrides ? false : expandSecretReferences
        });
      }

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_SECRET,
          metadata: {
            environment: environmentSlug,
            secretPath,
            secretId: secret.id,
            secretKey: secretName,
            secretVersion: secret.version,
            secretMetadata: secret.secretMetadata?.map((meta) => ({
              key: meta.key,
              isEncrypted: meta.isEncrypted,
              value: meta.isEncrypted ? AUDIT_LOG_SENSITIVE_VALUE : meta.value
            }))
          }
        }
      });

      await $sendSecretsEvent(PostHogEventTypes.SecretPulled, { projectId, environmentSlug, secretPath });

      return $toSecretOutput(secret);
    }
  );

  registerTool(
    "secrets-management.list-secret-versions",
    {
      description: canReadSecretValues
        ? "List a secret's versions, newest first, with their values if you have permission to read them."
        : "List a secret's versions, newest first, without their values, because this connection was not granted secrets:read.",
      inputSchema: z.object({
        secretId: z
          .string()
          .trim()
          .uuid()
          .describe("The secret's ID, from secrets-management.list-secrets or secrets-management.get-secret."),
        offset: z.number().int().min(0).max(10_000).default(0).describe("How many versions to skip."),
        limit: z.number().int().min(1).max(100).default(20).describe("How many versions to return.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ secretId, offset, limit }) => {
      // A version keeps the name it was written with, so the audit log takes the current one from the secret itself.
      const secret = await server.services.secret.getSecretByIdRaw({ ...actor, secretId, viewSecretValue: false });
      const secretVersions = await server.services.secret.getSecretVersions({ ...actor, secretId, offset, limit });
      if (!secretVersions.length) return [];

      if (canReadSecretValues && secretVersions.some((version) => !version.secretValueHidden && !version.isRedacted)) {
        void server.services.secretReadActivity.recordRead({
          actor: req.actor.type,
          actorId: req.actor.id,
          projectId: secret.projectId,
          secretIds: [secretId],
          referencesExpanded: false
        });
      }

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: secret.projectId,
        event: {
          type: EventType.LIST_SECRET_VERSIONS,
          metadata: {
            environment: secret.environment,
            secretPath: secret.secretPath,
            secretId,
            secretKey: secret.secretKey,
            secretVersions: secretVersions.map(({ version }) => version)
          }
        }
      });

      return secretVersions.map((secretVersion) => {
        const { id: versionId, ...version } = $toSecretOutput(secretVersion);
        return { versionId, ...version, isRedacted: secretVersion.isRedacted, createdAt: secretVersion.createdAt };
      });
    }
  );

  registerTool(
    "secrets-management.create-secret",
    {
      description: "Create a secret.",
      inputSchema: SecretLocationSchema.extend({
        secretName: NewSecretNameSchema.describe(RAW_SECRETS.CREATE.secretName),
        secretValue: SecretValueSchema.describe(RAW_SECRETS.CREATE.secretValue),
        secretComment: SecretCommentSchema.optional().describe(RAW_SECRETS.CREATE.secretComment),
        type: SecretTypeSchema
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async (args) => {
      const { projectId, environmentSlug, secretPath, secretName, secretValue, secretComment, type } = args;
      $assertCanWritePersonalSecret(type);
      const secretOperation = await server.services.secret.createSecretRaw({
        ...actor,
        projectId,
        environment: environmentSlug,
        secretPath,
        secretName,
        secretValue,
        secretComment,
        type
      });

      if (secretOperation.type === SecretProtectionType.Approval) {
        return $submittedForApproval(secretOperation.approval, args, SecretApprovalEvent.Create);
      }

      await $sendSecretsEvent(PostHogEventTypes.SecretCreated, args);
      return $appliedSecretWrite(EventType.CREATE_SECRET, args, secretOperation.secret);
    }
  );

  registerTool(
    "secrets-management.update-secret",
    {
      description: "Modify an existing secret's key, value, or comment.",
      inputSchema: SecretLocationSchema.extend({
        secretName: SecretLookupNameSchema.describe(RAW_SECRETS.UPDATE.secretName),
        newSecretName: NewSecretNameSchema.optional().describe(RAW_SECRETS.UPDATE.newSecretName),
        secretValue: SecretValueSchema.optional().describe(RAW_SECRETS.UPDATE.secretValue),
        secretComment: SecretCommentSchema.optional().describe(RAW_SECRETS.UPDATE.secretComment),
        type: SecretTypeSchema
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async (args) => {
      const { projectId, environmentSlug, secretPath, secretName, newSecretName, secretValue, secretComment, type } =
        args;
      $assertCanWritePersonalSecret(type);
      const secretOperation = await server.services.secret.updateSecretRaw({
        ...actor,
        projectId,
        environment: environmentSlug,
        secretPath,
        secretName,
        newSecretName,
        secretValue,
        secretComment,
        type
      });

      if (secretOperation.type === SecretProtectionType.Approval) {
        return $submittedForApproval(secretOperation.approval, args, SecretApprovalEvent.Update);
      }

      await $sendSecretsEvent(PostHogEventTypes.SecretUpdated, args);
      return $appliedSecretWrite(EventType.UPDATE_SECRET, args, secretOperation.secret);
    }
  );

  registerTool(
    "secrets-management.delete-secret",
    {
      description: "Delete a secret from one environment and folder.",
      inputSchema: SecretLocationSchema.extend({
        secretName: SecretLookupNameSchema.describe(RAW_SECRETS.DELETE.secretName),
        type: SecretTypeSchema
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async (args) => {
      const { projectId, environmentSlug, secretPath, secretName, type } = args;
      $assertCanWritePersonalSecret(type);
      const secretOperation = await server.services.secret.deleteSecretRaw({
        ...actor,
        projectId,
        environment: environmentSlug,
        secretPath,
        secretName,
        type
      });

      if (secretOperation.type === SecretProtectionType.Approval) {
        return $submittedForApproval(secretOperation.approval, args, SecretApprovalEvent.Delete);
      }

      const { secret } = secretOperation;
      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_SECRET,
          metadata: {
            environment: environmentSlug,
            secretPath,
            secretId: secret.id,
            secretKey: secretName,
            secretVersion: secret.version
          }
        }
      });

      await $sendSecretsEvent(PostHogEventTypes.SecretDeleted, args);

      return { id: secret.id, secretKey: secret.secretKey, deleted: true };
    }
  );

  registerTool(
    "secrets-management.list-secret-imports",
    {
      description:
        "List the secret imports in a folder. Each one brings the secrets of another folder, its source, into this folder.",
      inputSchema: SecretLocationSchema,
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, environmentSlug, secretPath }) => {
      // A replication keeps a second, reserved import that serves its copied secrets. The dashboard hides it too: an
      // agent that deleted it would empty the replication while the replication still showed.
      const secretImports = (
        await server.services.secretImport.getImports({
          ...actor,
          projectId,
          environment: environmentSlug,
          path: secretPath
        })
      ).filter(({ isReserved }) => !isReserved);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_SECRET_IMPORTS,
          metadata: {
            environment: environmentSlug,
            folderId: secretImports[0]?.folderId,
            numberOfImports: secretImports.length
          }
        }
      });

      return secretImports.map($toSecretImportOutput);
    }
  );

  registerTool(
    "secrets-management.create-secret-import",
    {
      description: "Import the secrets of another folder, the source, into a folder.",
      inputSchema: SecretLocationSchema.extend({
        secretPath: PathSchema.describe("The folder to import into, such as / or /app."),
        sourceEnvironmentSlug: EnvironmentSlugSchema.describe(SECRET_IMPORTS.CREATE.import.environment),
        sourceSecretPath: SourcePathSchema.describe(SECRET_IMPORTS.CREATE.import.path),
        sourceProjectId: ProjectIdSchema.optional().describe(
          "The ID of the project to import from, when it isn't projectId. The organization must allow cross-project secret sharing, and the source folder must be shared with this project."
        ),
        isReplication: z.boolean().default(false).describe(SECRET_IMPORTS.CREATE.isReplication)
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({
      projectId,
      environmentSlug,
      secretPath,
      sourceEnvironmentSlug,
      sourceSecretPath,
      sourceProjectId,
      isReplication
    }) => {
      const secretImport = await server.services.secretImport.createImport({
        ...actor,
        projectId,
        environment: environmentSlug,
        path: secretPath,
        isReplication,
        data: { environment: sourceEnvironmentSlug, path: sourceSecretPath, sourceProjectId }
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_SECRET_IMPORT,
          metadata: {
            secretImportId: secretImport.id,
            folderId: secretImport.folderId,
            importFromSecretPath: secretImport.importPath,
            importFromEnvironment: secretImport.importEnv.slug,
            importToEnvironment: environmentSlug,
            importToSecretPath: secretPath
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.SecretImportCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          projectId,
          importFromEnvironment: secretImport.importEnv.slug,
          importFromSecretPath: secretImport.importPath,
          importToEnvironment: environmentSlug,
          importToSecretPath: secretPath
        }
      });

      return $toSecretImportOutput(secretImport);
    }
  );

  registerTool(
    "secrets-management.update-secret-import",
    {
      description: "Change a secret import's source, or its position among the folder's imports.",
      inputSchema: SecretLocationSchema.extend({
        secretPath: PathSchema.describe("The folder the secret import is in."),
        secretImportId: SecretImportIdSchema.describe(
          "The ID of the secret import to update, from secrets-management.list-secret-imports."
        ),
        sourceEnvironmentSlug: EnvironmentSlugSchema.optional().describe(SECRET_IMPORTS.UPDATE.import.environment),
        sourceSecretPath: SourcePathSchema.optional().describe(SECRET_IMPORTS.UPDATE.import.path),
        position: PositionSchema.optional().describe(SECRET_IMPORTS.UPDATE.import.position)
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({
      projectId,
      environmentSlug,
      secretPath,
      secretImportId,
      sourceEnvironmentSlug,
      sourceSecretPath,
      position
    }) => {
      const secretImport = await server.services.secretImport.updateImport({
        ...actor,
        id: secretImportId,
        projectId,
        environment: environmentSlug,
        path: secretPath,
        data: { environment: sourceEnvironmentSlug, path: sourceSecretPath, position }
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.UPDATE_SECRET_IMPORT,
          metadata: {
            secretImportId: secretImport.id,
            folderId: secretImport.folderId,
            position: secretImport.position,
            importToEnvironment: environmentSlug,
            importToSecretPath: secretPath
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.SecretImportUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { projectId, importId: secretImport.id }
      });

      return $toSecretImportOutput(secretImport);
    }
  );

  registerTool(
    "secrets-management.delete-secret-import",
    {
      description: "Delete a secret import. The source folder and its secrets are not changed.",
      inputSchema: SecretLocationSchema.extend({
        secretPath: PathSchema.describe("The folder the secret import is in."),
        secretImportId: SecretImportIdSchema.describe(
          "The ID of the secret import to delete, from secrets-management.list-secret-imports."
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({ projectId, environmentSlug, secretPath, secretImportId }) => {
      const secretImport = await server.services.secretImport.deleteImport({
        ...actor,
        id: secretImportId,
        projectId,
        environment: environmentSlug,
        path: secretPath
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_SECRET_IMPORT,
          metadata: {
            secretImportId: secretImport.id,
            folderId: secretImport.folderId,
            importFromEnvironment: secretImport.importEnv.slug,
            importFromSecretPath: secretImport.importPath,
            importToEnvironment: environmentSlug,
            importToSecretPath: secretPath
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.SecretImportDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { projectId, importId: secretImport.id }
      });

      return { id: secretImport.id, deleted: true };
    }
  );

  registerTool(
    "secrets-management.list-dynamic-secrets",
    {
      description:
        "List the dynamic secrets in a folder, with their provider and lease TTLs. A dynamic secret creates a new short-lived credential, such as a database user, each time a lease is created from it.",
      inputSchema: SecretLocationSchema,
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, environmentSlug, secretPath }) => {
      const { dynamicSecrets } = await server.services.dynamicSecret.listDynamicSecretsByEnv({
        ...actor,
        projectId,
        environmentSlug,
        path: secretPath
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.LIST_DYNAMIC_SECRETS,
          metadata: { environment: environmentSlug, secretPath, projectId }
        }
      });

      return dynamicSecrets.map((dynamicSecret) => $toDynamicSecretOutput(dynamicSecret));
    }
  );

  registerTool(
    "secrets-management.create-dynamic-secret",
    {
      description:
        "Create a dynamic secret. Infisical stores the provider's admin credentials and uses them to create a new credential for each lease. Needs a plan that includes dynamic secrets.",
      inputSchema: SecretLocationSchema.extend({
        secretPath: PathSchema.describe("The folder to create the dynamic secret in."),
        dynamicSecretName: NewDynamicSecretNameSchema.describe("The dynamic secret's name, such as postgres-readonly."),
        provider: DynamicSecretProviderInputSchema.describe("The provider and its settings."),
        defaultTTL: TtlSchema.describe("How long a lease lasts when it's created without a TTL, such as 1h."),
        maxTTL: TtlSchema.optional().describe(
          "The longest a lease can last from when it's created, renewals included, such as 24h. Without it, there's no limit."
        ),
        metadata: DynamicSecretMetadataSchema.optional().describe(
          'Metadata as key and value pairs, such as [{"key": "team", "value": "platform"}]. A role can allow creating, changing or leasing only the dynamic secrets that have certain metadata.'
        ),
        usernameTemplate: DynamicSecretUsernameTemplateSchema.optional().describe(
          "How each lease's username is built, such as {{randomUsername}} or {{identity.name}}-{{random 5}}. It can use randomUsername, unixTimestamp, identity.name, dynamicSecret.name, dynamicSecret.type and random N, and the helpers truncate, replace, uppercase and lowercase. Without it, usernames are random. Providers that don't create users ignore it."
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({
      projectId: requestedProjectId,
      environmentSlug,
      secretPath,
      dynamicSecretName,
      provider,
      defaultTTL,
      maxTTL,
      metadata,
      usernameTemplate
    }) => {
      $assertCanManageDynamicSecrets();
      const { projectId, ...dynamicSecret } = await server.services.dynamicSecret.create({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        name: dynamicSecretName,
        provider,
        defaultTTL,
        maxTTL,
        metadata,
        usernameTemplate
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_DYNAMIC_SECRET,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            defaultTTL: dynamicSecret.defaultTTL,
            maxTTL: dynamicSecret.maxTTL,
            gatewayV2Id: dynamicSecret.gatewayV2Id,
            usernameTemplate: dynamicSecret.usernameTemplate,
            environment: environmentSlug,
            secretPath,
            projectId
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.DynamicSecretCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          provider: dynamicSecret.type,
          projectId,
          environment: environmentSlug,
          secretPath,
          defaultTTL: `${ms(dynamicSecret.defaultTTL) / 1000}s`,
          maxTTL: dynamicSecret.maxTTL ? `${ms(dynamicSecret.maxTTL) / 1000}s` : null,
          hasGateway: Boolean(dynamicSecret.gatewayV2Id)
        }
      });

      return $toDynamicSecretOutput(dynamicSecret);
    }
  );

  registerTool(
    "secrets-management.update-dynamic-secret",
    {
      description:
        "Change a dynamic secret's name, TTLs, metadata, username template or provider settings. Only what you pass changes. Needs a plan that includes dynamic secrets.",
      inputSchema: SecretLocationSchema.extend({
        dynamicSecretName: DynamicSecretNameSchema,
        newDynamicSecretName: NewDynamicSecretNameSchema.optional().describe("A new name for the dynamic secret."),
        defaultTTL: TtlSchema.optional().describe(
          "How long a lease lasts when it's created without a TTL, such as 1h."
        ),
        maxTTL: TtlSchema.nullable()
          .optional()
          .describe(
            "The longest a lease can last from when it's created, renewals included, such as 24h. null removes the limit."
          ),
        metadata: DynamicSecretMetadataSchema.optional().describe(
          'Replaces all of the dynamic secret\'s metadata, such as [{"key": "team", "value": "platform"}]. [] removes it. secrets-management.list-dynamic-secrets shows the current metadata.'
        ),
        usernameTemplate: DynamicSecretUsernameTemplateSchema.nullable()
          .optional()
          .describe(
            "A new username template for leases created from now on, written as in secrets-management.create-dynamic-secret. null removes it, so usernames are random."
          ),
        inputs: z
          .record(z.unknown())
          .optional()
          .describe(
            'The provider settings to change, such as {"host": "db.internal"}. Settings you leave out keep their stored values, so the admin password doesn\'t need to be sent again.'
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({
      projectId: requestedProjectId,
      environmentSlug,
      secretPath,
      dynamicSecretName,
      newDynamicSecretName,
      defaultTTL,
      maxTTL,
      metadata,
      usernameTemplate,
      inputs
    }) => {
      $assertCanManageDynamicSecrets();
      const { dynamicSecret, updatedFields, projectId } = await server.services.dynamicSecret.updateByName({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        name: dynamicSecretName,
        newName: newDynamicSecretName,
        defaultTTL,
        maxTTL,
        metadata,
        usernameTemplate,
        // Partial: the service lays these over the stored inputs and checks the result with the provider's schema.
        inputs: inputs as TUpdateDynamicSecretDTO["inputs"]
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.UPDATE_DYNAMIC_SECRET,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            environment: environmentSlug,
            secretPath,
            projectId,
            updatedFields
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.DynamicSecretUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { provider: dynamicSecret.type, projectId, environment: environmentSlug, secretPath }
      });

      return $toDynamicSecretOutput(dynamicSecret);
    }
  );

  registerTool(
    "secrets-management.delete-dynamic-secret",
    {
      description: `Delete a dynamic secret. Its leases are revoked first, so anything using their credentials loses access. While that runs in the background, the dynamic secret shows the status ${DynamicSecretStatus.Deleting}.`,
      inputSchema: SecretLocationSchema.extend({
        dynamicSecretName: DynamicSecretNameSchema,
        isForced: z
          .boolean()
          .default(false)
          .describe(
            "Delete it without revoking its leases at the provider, for when the provider was changed outside Infisical. The users its leases created stay at the provider."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({ projectId: requestedProjectId, environmentSlug, secretPath, dynamicSecretName, isForced }) => {
      $assertCanManageDynamicSecrets();
      const { projectId, ...dynamicSecret } = await server.services.dynamicSecret.deleteByName({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        name: dynamicSecretName,
        isForced
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_DYNAMIC_SECRET,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            environment: environmentSlug,
            secretPath,
            projectId
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.DynamicSecretDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { provider: dynamicSecret.type, projectId, environment: environmentSlug, secretPath, isForced }
      });

      return $toDynamicSecretOutput(dynamicSecret);
    }
  );

  registerTool(
    "secrets-management.create-dynamic-secret-lease",
    {
      description:
        "Create a lease: a new short-lived credential, such as a database user and password, from a dynamic secret. The credential is returned only this once. It's revoked when the lease expires. Needs a plan that includes dynamic secrets.",
      inputSchema: SecretLocationSchema.extend({
        dynamicSecretName: DynamicSecretNameSchema,
        ttl: TtlSchema.optional().describe(
          "How long the lease lasts, such as 1h. Without it, the dynamic secret's default TTL applies."
        ),
        config: z
          .object({
            namespace: z
              .string()
              .trim()
              .min(1)
              .max(253)
              .optional()
              .describe(
                "Kubernetes only: the namespace to create the lease in. Without it, the dynamic secret's first namespace is used."
              ),
            principals: z
              .array(z.string().trim().min(1).max(255))
              .min(1)
              .max(50)
              .optional()
              .describe("SSH only, and required there: the principals the certificate is valid for.")
          })
          .optional()
          .describe("Settings that only some providers take.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ projectId: requestedProjectId, environmentSlug, secretPath, dynamicSecretName, ttl, config }) => {
      $assertCanManageDynamicSecrets();
      const { lease, data, dynamicSecret, projectId } = await server.services.dynamicSecretLease.create({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        name: dynamicSecretName,
        ttl,
        config
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            projectId,
            environment: environmentSlug,
            secretPath,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            leaseExpireAt: lease.expireAt
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.DynamicSecretLeaseCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          provider: dynamicSecret.type,
          projectId,
          environment: environmentSlug,
          secretPath,
          dynamicSecretId: dynamicSecret.id,
          ttl: $leaseTtlForEvent(lease.expireAt)
        }
      });

      return { lease: $toDynamicSecretLeaseOutput(lease), credentials: data };
    }
  );

  registerTool(
    "secrets-management.list-dynamic-secret-leases",
    {
      description: "List a dynamic secret's leases, with when each expires. Their credentials aren't returned.",
      inputSchema: SecretLocationSchema.extend({ dynamicSecretName: DynamicSecretNameSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId: requestedProjectId, environmentSlug, secretPath, dynamicSecretName }) => {
      $assertCanManageDynamicSecrets();
      const { leases, dynamicSecret, projectId } = await server.services.dynamicSecretLease.listLeases({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        name: dynamicSecretName
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.LIST_DYNAMIC_SECRET_LEASES,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            environment: environmentSlug,
            secretPath,
            projectId,
            leaseCount: leases.length
          }
        }
      });

      return leases.map((lease) => $toDynamicSecretLeaseOutput(lease));
    }
  );

  registerTool(
    "secrets-management.renew-dynamic-secret-lease",
    {
      description:
        "Extend a lease by adding time to its current expiry. The new expiry can't go past the dynamic secret's max TTL, counted from when the lease was created. Needs a plan that includes dynamic secrets.",
      inputSchema: SecretLocationSchema.extend({
        leaseId: DynamicSecretLeaseIdSchema,
        ttl: TtlSchema.optional().describe(
          "How much time to add, such as 1h. Without it, the dynamic secret's default TTL is added."
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ projectId: requestedProjectId, environmentSlug, secretPath, leaseId, ttl }) => {
      $assertCanManageDynamicSecrets();
      const { lease, dynamicSecret, projectId } = await server.services.dynamicSecretLease.renewLease({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        leaseId,
        ttl
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.RENEW_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            newLeaseExpireAt: lease.expireAt,
            environment: environmentSlug,
            secretPath,
            projectId
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.DynamicSecretLeaseRenewed,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          provider: dynamicSecret.type,
          projectId,
          environment: environmentSlug,
          secretPath,
          dynamicSecretId: dynamicSecret.id,
          ttl: $leaseTtlForEvent(lease.expireAt)
        }
      });

      return $toDynamicSecretLeaseOutput(lease);
    }
  );

  registerTool(
    "secrets-management.revoke-dynamic-secret-lease",
    {
      description: `Revoke a lease: the provider deletes its credential, so anything using it loses access. If the provider fails to delete it, the lease stays with the status ${DynamicSecretLeaseStatus.FailedDeletion} and the reason in statusDetails.`,
      inputSchema: SecretLocationSchema.extend({
        leaseId: DynamicSecretLeaseIdSchema,
        isForced: z
          .boolean()
          .default(false)
          .describe(
            "Remove the lease even if revoking it at the provider fails, for when its credential was already removed there by hand."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({ projectId: requestedProjectId, environmentSlug, secretPath, leaseId, isForced }) => {
      $assertCanManageDynamicSecrets();
      const { lease, dynamicSecret, projectId } = await server.services.dynamicSecretLease.revokeLease({
        ...actor,
        projectSlug: await $getProjectSlug(requestedProjectId),
        environmentSlug,
        path: secretPath,
        leaseId,
        isForced
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            leaseStatus: lease.status,
            environment: environmentSlug,
            secretPath,
            projectId,
            isForced
          }
        }
      });

      await sendEvent({
        event: PostHogEventTypes.DynamicSecretLeaseRevoked,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          provider: dynamicSecret.type,
          projectId,
          environment: environmentSlug,
          secretPath,
          dynamicSecretId: dynamicSecret.id
        }
      });

      return $toDynamicSecretLeaseOutput(lease);
    }
  );

  // The insights service refuses an organization whose plan lacks Secret Access Insights, saying so, so these tools need
  // no plan check of their own.
  registerTool(
    "secrets-management.list-stale-secrets",
    {
      description: `List the secrets in a project that haven't changed in ${STALE_SECRET_THRESHOLD_DAYS} days, oldest first, so they can be rotated or removed. The list can be up to ${KeyStoreTtls.InsightsCacheInSeconds / 60} minutes old, so a secret changed in that time may still appear with its old change date; that doesn't mean the change failed. Needs a plan that includes Secret Access Insights.`,
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        offset: z.number().int().min(0).max(10_000).default(0).describe("How many stale secrets to skip."),
        limit: z.number().int().min(1).max(100).default(50).describe("How many stale secrets to return.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, offset, limit }) => {
      const { staleSecrets, totalStaleCount } = await server.services.insights.getSummary(
        { projectId, staleSecretsOffset: offset, staleSecretsLimit: limit },
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_SUMMARY, metadata: { projectId } }
      });

      return {
        staleSecrets: staleSecrets.map(({ key, environment, secretPath, updatedAt }) => ({
          secretKey: key,
          environmentSlug: environment,
          secretPath,
          lastChangedAt: updatedAt
        })),
        totalStaleCount
      };
    }
  );

  registerTool(
    "secrets-management.list-audit-logs",
    {
      description:
        "List a Secrets Management project's audit logs, newest first: who did what, when, and from where. Covers the start of yesterday (UTC) until now unless you pass dates. Every call adds a View Audit Logs entry, so to read further pages pass the endDate this call returns, or newer entries shift the pages. Needs a plan that includes audit logs.",
      inputSchema: z
        .object({
          projectId: ProjectIdSchema,
          environmentSlug: EnvironmentSlugSchema.optional().describe(AUDIT_LOGS.EXPORT.environment),
          secretPath: z
            .string()
            .trim()
            .max(1024)
            .transform(prefixWithSlash)
            .transform(removeTrailingSlash)
            .optional()
            .describe(AUDIT_LOGS.EXPORT.secretPath),
          secretKey: SecretLookupNameSchema.optional().describe(AUDIT_LOGS.EXPORT.secretKey),
          eventTypes: z
            .array(
              z
                .string()
                .trim()
                .max(255)
                .refine(
                  (type): type is EventType => AUDIT_LOG_EVENT_TYPES.has(type),
                  (type) => ({
                    message: `${type} is not an audit log event type.`
                  })
                )
            )
            .min(1)
            .max(50)
            .optional()
            .describe(
              "Only these event types, such as get-secret, get-secrets, create-secret, update-secret or delete-secret."
            ),
          startDate: z.string().max(64).datetime().optional().describe(AUDIT_LOGS.EXPORT.startDate),
          endDate: z.string().max(64).datetime().optional().describe(AUDIT_LOGS.EXPORT.endDate),
          offset: z.number().int().min(0).max(10_000).default(0).describe("How many audit logs to skip."),
          limit: z.number().int().min(1).max(100).default(20).describe("How many audit logs to return.")
        })
        // A missing date gets its default before the range is checked, so one date alone can't escape the check.
        .transform(({ startDate, endDate, ...filters }) => ({
          ...filters,
          startDate: startDate || getLastMidnightDateISO(),
          endDate: endDate || new Date().toISOString()
        }))
        .superRefine(({ startDate, endDate, environmentSlug, secretPath, secretKey, eventTypes }, ctx) => {
          const latestEndDate = new Date(startDate);
          latestEndDate.setMonth(latestEndDate.getMonth() + 3);
          if (new Date(endDate) < new Date(startDate)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["endDate"],
              message:
                "End date cannot be before start date. Without a start date, the range starts at the start of yesterday (UTC)."
            });
          } else if (new Date(endDate) > latestEndDate) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["endDate"],
              message: "Dates must be within 3 months. Without an end date, the range ends now."
            });
          }

          // The audit log store applies these filters only when the event types include a secret event, and would
          // otherwise drop them without saying so.
          if (
            (environmentSlug || secretPath || secretKey) &&
            eventTypes &&
            !AuditLogFilter.includesSecretEvent(eventTypes)
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["eventTypes"],
              message: `environmentSlug, secretPath and secretKey only filter these secret events: ${AuditLogFilter.SECRET_EVENT_TYPES.join(", ")}. Add one of them to eventTypes, or leave those filters out.`
            });
          }
        }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, environmentSlug, secretPath, secretKey, eventTypes, startDate, endDate, offset, limit }) => {
      // The connection's scopes are for Secrets Management, so other products' logs stay out of the tool, including
      // PAM's, which PAM's own permissions decide rather than the project's.
      const project = await server.services.projectManagement.getProject({
        ...actor,
        filter: { projectId }
      });
      if (project.type !== ProjectType.SecretManager) {
        throw new BadRequestError({
          message: `Project ${projectId} isn't a Secrets Management project. secrets-management.list-audit-logs only reads the audit logs of Secrets Management projects, which secrets-management.list-projects returns.`
        });
      }

      const auditLogs = await server.services.auditLogQuery.listAuditLogs({
        ...actor,
        filter: {
          projectId,
          environment: environmentSlug,
          secretPath,
          secretKey,
          eventType: eventTypes,
          startDate,
          endDate,
          offset,
          limit
        }
      });

      // Every page records a view, not only the first as on the REST route: the client picks the offset, so a reader
      // could otherwise skip the one page that records it.
      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: { type: EventType.VIEW_AUDIT_LOGS, metadata: {} }
      });

      const distinctId = getTelemetryDistinctId(req);
      await sendEvent({
        event: PostHogEventTypes.AuditLogsViewed,
        distinctId,
        organizationId: req.actor.orgId,
        dedup: {
          key: KeyStorePrefixes.TelemetryAuditLogsViewed(req.actor.orgId, distinctId),
          ttlSeconds: KeyStoreTtls.TelemetryAuditLogsViewedInSeconds
        },
        properties: {
          orgId: req.actor.orgId,
          projectId,
          resultCount: auditLogs.length,
          dateRangeStart: startDate,
          dateRangeEnd: endDate,
          actorType: req.actor.type
        }
      });

      return {
        startDate,
        endDate,
        auditLogs: auditLogs.map(({ id, createdAt, event, actor: logActor, ipAddress, userAgent, userAgentType }) => ({
          id,
          createdAt,
          event: { type: event.type, metadata: event.metadata },
          actor: logActor,
          ipAddress,
          userAgent,
          userAgentType
        }))
      };
    }
  );

  registerTool(
    "secrets-management.list-rotations-and-reminders",
    {
      description:
        "List what needs attention in a project: secret rotations and reminders due in the next 7 days or overdue, and rotations that failed. Needs a plan that includes Secret Access Insights.",
      inputSchema: z.object({ projectId: ProjectIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId }) => {
      const { upcomingRotations, failedRotations, upcomingReminders, overdueReminders } =
        await server.services.insights.getSummary({ projectId }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_SUMMARY, metadata: { projectId } }
      });

      return { upcomingRotations, failedRotations, upcomingReminders, overdueReminders };
    }
  );

  registerTool(
    "secrets-management.get-secrets-calendar",
    {
      description:
        "List the secret rotations and reminders a project has scheduled in one calendar month. Needs a plan that includes Secret Access Insights.",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        month: z.number().int().min(1).max(12).describe("The month, from 1 for January to 12 for December."),
        year: z.number().int().min(2000).max(2100).describe("The four-digit year.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, month, year }) => {
      const calendar = await server.services.insights.getCalendar({ projectId, month, year }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_CALENDAR, metadata: { projectId, month, year } }
      });

      return calendar;
    }
  );

  registerTool(
    "secrets-management.get-secret-access-volume",
    {
      description:
        "Get how many times a project's secrets were read on each of the last 7 days, and by which users and machine identities. Needs a plan that includes Secret Access Insights.",
      inputSchema: z.object({ projectId: ProjectIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId }) => {
      const accessVolume = await server.services.insights.getAccessVolume({ projectId }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_ACCESS_VOLUME, metadata: { projectId } }
      });

      return accessVolume;
    }
  );

  registerTool(
    "secrets-management.get-auth-method-usage",
    {
      description:
        "Get how many times each authentication method was used to read a project's secrets. Needs a plan that includes Secret Access Insights.",
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        days: z.number().int().min(1).max(90).default(30).describe("How many days back to count.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, days }) => {
      const authMethods = await server.services.insights.getAuthMethodDistribution({ projectId, days }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_AUTH_METHODS, metadata: { projectId, days } }
      });

      return authMethods;
    }
  );

  registerTool(
    "secrets-management.list-duplicate-secrets",
    {
      description:
        "List the groups of secrets in a project that hold the same value, so the copies can be replaced with one shared secret. Returns no groups while secretBlindIndexEnabled is false. Needs a plan that includes Secret Access Insights.",
      inputSchema: z.object({ projectId: ProjectIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId }) => {
      const { result } = await server.services.insights.getSecretsDuplication({ projectId }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_DUPLICATION, metadata: { projectId } }
      });

      return result;
    }
  );

  registerTool(
    "secrets-management.list-unused-access",
    {
      description: `List the users and machine identities in a project that can read secrets they haven't read in the last ${SECRET_READ_ACTIVITY_WINDOW_DAYS} days, those with the most such secrets first, so their access can be reduced. Project admins are left out. The list is recomputed at most once every ${KeyStoreTtls.InsightsUnusedAccessCacheInSeconds / 3600} hours and is empty until unusedAccessFrom. Needs a plan that includes Secret Access Insights.`,
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        offset: z.number().int().min(0).max(10_000).default(0).describe("How many users and identities to skip."),
        limit: z.number().int().min(1).max(100).default(20).describe("How many users and identities to return."),
        search: z.string().trim().max(255).optional().describe("Only return users and identities whose name matches.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, offset, limit, search }) => {
      const { result } = await server.services.secretReadActivity.listUnusedAccess(
        { projectId, offset, limit, search },
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_UNUSED_ACCESS, metadata: { projectId } }
      });

      return result;
    }
  );

  registerTool(
    "secrets-management.list-unused-access-secrets",
    {
      description: `List the secrets one user or machine identity can read but hasn't read in the last ${SECRET_READ_ACTIVITY_WINDOW_DAYS} days. Returns at most 200 secrets, and only those you can see. Needs a plan that includes Secret Access Insights.`,
      inputSchema: z.object({
        projectId: ProjectIdSchema,
        actorType: z
          .enum([ActorType.USER, ActorType.IDENTITY])
          .describe(
            "Whether the ID belongs to a user or a machine identity, from secrets-management.list-unused-access."
          ),
        actorId: z
          .string()
          .uuid()
          .describe("The user or machine identity ID, from secrets-management.list-unused-access.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, actorType, actorId }) => {
      const { result } = await server.services.secretReadActivity.getUnusedAccessActor(
        { projectId, actorType, actorId },
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_UNUSED_ACCESS,
          metadata: { projectId, principalType: actorType, principalId: actorId, principalName: result.actor.name }
        }
      });

      return result;
    }
  );

  registerTool(
    "secrets-management.get-secret-read-activity",
    {
      description:
        "List the users and machine identities that can read a secret's value, with when each last read it and whether that counts as unused access. Needs a plan that includes Secret Access Insights.",
      inputSchema: SecretLocationSchema.extend({
        secretName: SecretLookupNameSchema.describe(RAW_SECRETS.GET.secretName)
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId, environmentSlug, secretPath, secretName }) =>
      server.services.secretReadActivity.getSecretReadActivity(
        { projectId, environment: environmentSlug, secretPath, secretName },
        req.actor
      )
  );

  registerTool(
    "secrets-management.get-project-counts",
    {
      description:
        "Count the secrets, folders, dynamic secrets, secret rotations and honey tokens in a project. Needs a plan that includes Secret Access Insights.",
      inputSchema: z.object({ projectId: ProjectIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ projectId }) => {
      const counts = await server.services.insights.getCounts({ projectId }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_COUNTS, metadata: { projectId } }
      });

      return counts;
    }
  );
};
