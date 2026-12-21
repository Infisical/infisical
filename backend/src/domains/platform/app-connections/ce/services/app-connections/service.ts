import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { getMissingGatewayMessage } from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermission,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { AppConnection } from "../../models/app-connection";
import { VALIDATE_APP_CONNECTION_CREDENTIALS_SCHEMA_MAP } from "../../models/app-connection-credential-schema-map";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAppConnectionWithFederatedCredential } from "../../models/app-connection-federated-credential";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import {
  TAppConnection,
  TAppConnectionConfig,
  TAppConnectionInput,
  TAppConnectionRaw,
  TAppConnectionScope
} from "../../models/app-connection-types";
import { ConnectionMethod } from "../../models/connection-method";
import { ConnectionScope } from "../../models/connection-scope";
import { planRotationChange, TRotationChangeRequest } from "../../models/credential-rotation/rotation-change";
import { TRotationTiming } from "../../models/credential-rotation/rotation-schedule";
import { GatewayRoute } from "../../models/gateway-route";
import { TCredentialRotationService } from "../credential-rotation/service";
import {
  TAppConnectionsStores,
  TConnectionProviderRegistry,
  TCredentialRotationProviders,
  TGatewayServices
} from "../dependencies";
import { AppConnectionsDependents } from "../helpers/app-connections-dependents";
import { decryptJson, encryptJson, hashEncryptedCredentials, prepareDataKey } from "../helpers/connection-cipher";
import { ConnectionPermissions, orgConnectionCheck, projectConnectionCheck } from "../helpers/connection-permissions";
import {
  createCredentialRotation,
  enableAutoRotation,
  TCredentialRotationChangeDeps,
  updateCredentialRotation
} from "../helpers/credential-rotation-changes";
import { decryptAppConnection, decryptListedConnection } from "../helpers/decrypt-app-connection";
import { enterpriseAppCheck } from "../helpers/enterprise-app-check";
import { LegacyPorts } from "../helpers/legacy-ports";

export type TCreateAppConnectionDTO = Pick<
  TAppConnectionInput,
  | "credentials"
  | "method"
  | "name"
  | "app"
  | "description"
  | "isPlatformManagedCredentials"
  | "gatewayId"
  | "gatewayPoolId"
  | "projectId"
  | "rotation"
  | "isAutoRotationEnabled"
> & {
  configuration?: Record<string, unknown>;
};

export type TUpdateAppConnectionDTO = Partial<
  Omit<TCreateAppConnectionDTO, "method" | "app" | "projectId" | "rotation">
> & {
  connectionId: string;
  rotation?: {
    rotationInterval?: number;
    rotateAtUtc?: { hours: number; minutes: number };
  };
};

export type TGetAppConnectionByNameDTO = {
  connectionName: string;
  projectId?: string;
};

const PENDING_DCV_REQUESTS_SHOWN = 3;

const GATEWAY_PLAN_MESSAGE =
  "Your current plan does not support gateway usage with app connections. Please upgrade your plan or contact Infisical Sales for assistance.";

const notFound = (connectionId: string) =>
  new EntityNotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

export type TAppConnectionsService = {
  listAppConnections(
    actor: TActorContext,
    provider?: AppConnectionProvider,
    projectId?: string
  ): Promise<TAppConnectionWithFederatedCredential[]>;
  findAppConnectionById(
    provider: AppConnectionProvider,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ): Promise<TAppConnectionWithFederatedCredential>;
  findAppConnectionByName(
    provider: AppConnectionProvider,
    dto: TGetAppConnectionByNameDTO,
    actor: TActorContext
  ): Promise<TAppConnectionWithFederatedCredential>;
  createAppConnection(
    dto: TCreateAppConnectionDTO,
    actor: TActorContext
  ): Promise<TAppConnectionWithFederatedCredential>;
  updateAppConnection(
    app: AppConnectionProvider,
    dto: TUpdateAppConnectionDTO,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ): Promise<TAppConnectionWithFederatedCredential>;
  deleteAppConnection(
    provider: AppConnectionProvider,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ): Promise<TAppConnectionWithFederatedCredential>;
  triggerCredentialRotation(
    dto: { app: AppConnectionProvider; connectionId: string },
    actor: TActorContext,
    scope?: TAppConnectionScope
  ): Promise<void>;
  // Joins the caller's tx, so a resource limit check reads the primary and is atomic with the write it guards.
  within(tx: TTransaction): TAppConnectionsTransaction;
};

export type TAppConnectionsTransaction = {
  // Skips connections in projects being deleted.
  countInOrgTree(rootOrgId: string): Promise<number>;
  countByProject(projectId: string): Promise<number>;
};

export class AppConnectionsService implements TAppConnectionsService {
  constructor(
    private readonly stores: Omit<TAppConnectionsStores, "locks">,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly projectsService: TProjectsService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly licenseService: TLicenseService,
    private readonly credentialRotationService: TCredentialRotationService,
    private readonly rotationProviders: TCredentialRotationProviders,
    private readonly providers: TConnectionProviderRegistry,
    private readonly gateway: TGatewayServices,
    private readonly legacyPorts: LegacyPorts,
    private readonly dependents: AppConnectionsDependents,
    private readonly connectionPermissions: ConnectionPermissions,
    private readonly rotationTiming: TRotationTiming
  ) {}

  private rotationChangeDeps(stores: TAppConnectionsStores, tx: TTransaction): TCredentialRotationChangeDeps {
    const { gatewayConnectionService, gatewayRoutingService } = this.gateway;
    return {
      stores,
      dataKeyService: this.kmsDataKeyService.within(tx),
      rotationProviders: this.rotationProviders,
      providerServices: { gatewayConnectionService, gatewayRoutingService },
      timing: this.rotationTiming
    };
  }

  private async assertGatewayAttachable(gatewayId: string, orgId: string) {
    const gateway = await this.gateway.gatewayReadService.findGatewayById({ gatewayId, orgId });
    if (!gateway) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
    await this.gateway.gatewayAttachService.assertIndividualGatewayAllowed({ orgId, gatewayId });
  }

  async listAppConnections(actor: TActorContext, provider?: AppConnectionProvider, projectId?: string) {
    const listings = projectId
      ? await this.listReadableInProject(actor, projectId, provider)
      : await this.listReadableInOrg(actor, provider);

    const decrypted = await Promise.all(
      listings
        .sort((a, b) => a.connection.name.toLowerCase().localeCompare(b.connection.name.toLowerCase()))
        .map((listing) => decryptListedConnection(listing, this.kmsDataKeyService))
    );

    return decrypted.map((connection) => this.providers.withFederatedCredential(connection));
  }

  async findAppConnectionById(
    provider: AppConnectionProvider,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) {
    const connection = await this.getVisible(connectionId, actor, scope);
    await this.connectionPermissions.assert("Read", connection, actor);
    connection.assertProvider(provider);

    return this.reveal(connection);
  }

  async findAppConnectionByName(
    provider: AppConnectionProvider,
    { connectionName, projectId }: TGetAppConnectionByNameDTO,
    actor: TActorContext
  ) {
    const connection = await this.stores.appConnectionStore.findByName({
      name: connectionName,
      orgId: actor.org.id,
      projectId
    });

    if (!connection) {
      throw new EntityNotFoundError({
        message: `Could not find App Connection with name ${connectionName} in ${projectId ? "project" : "organization"} scope.`
      });
    }

    await this.connectionPermissions.assert("Read", connection, actor);

    if (connection.provider !== provider) {
      throw new RuleViolationError({
        message: `App Connection with name ${connectionName} is not for App "${provider}"`
      });
    }

    return this.reveal(connection);
  }

  async createAppConnection(
    {
      method,
      app,
      credentials,
      configuration,
      gatewayId,
      gatewayPoolId,
      projectId,
      rotation,
      isAutoRotationEnabled,
      ...params
    }: TCreateAppConnectionDTO,
    actor: TActorContext
  ) {
    GatewayRoute.assertSingleTarget({ gatewayId, gatewayPoolId });
    const { productConnectionCatalog } = this.dependents.get();
    const connectionMethod = ConnectionMethod.of(app, method);
    connectionMethod.assertRoutable(GatewayRoute.of({ gatewayId, gatewayPoolId }));
    const { usesGitHubApp } = connectionMethod;

    const orgPermission = await this.orgPermissionService.getOrgPermission({ actor });
    const projectType = projectId ? await this.requireProjectType(projectId) : undefined;

    if (projectId) {
      const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert(projectConnectionCheck("Create"));

      if (projectType && productConnectionCatalog.refusesOnCreate(app, projectType)) {
        const supported = (await this.providers.listOptions(projectType)).map((option) => option.name);
        throw new RuleViolationError({
          message: `${APP_CONNECTION_NAME_MAP[app]} Connections can't be used in this project. It supports: ${supported.join(", ")}.`
        });
      }
    } else {
      orgPermission.assert(orgConnectionCheck("Create"));
    }

    if (gatewayId) {
      await this.assertPlanAllowsGateways(actor.org.id);
      orgPermission.assert({
        action: OrgPermissionGatewayActions.AttachGateways,
        subject: OrgPermissionSubjects.Gateway
      });
      await this.assertGatewayAttachable(gatewayId, actor.org.id);
    }

    if (gatewayPoolId) {
      await this.gateway.gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }

    await enterpriseAppCheck(
      this.licenseService,
      app,
      actor.org.id,
      "Failed to create app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    );

    if (usesGitHubApp && projectId) {
      const gitHubAppId = connectionMethod.gitHubAppIdIn(credentials);
      if (gitHubAppId) await this.assertMayUseGitHubApp(gitHubAppId, actor.org.id, orgPermission);
    }

    // Before validation: platform-managed creds create something at the provider, and a refusal later would orphan it.
    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    if (limits.max(ResourceLimit.AppConnectionsPerOrg) !== null) {
      limits.assertWithin({
        limit: ResourceLimit.AppConnectionsPerOrg,
        used: await this.stores.appConnectionStore.countInOrgTree(actor.org.rootOrgId, { readFrom: ReadFrom.Primary }),
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} app connections. Delete app connections you no longer use before creating another.`
      });
    }

    const scope = ConnectionScope.of({ orgId: actor.org.id, projectId });

    const { credentials: validatedCredentials, gatewayId: validationGatewayId } = await this.validate(
      {
        app,
        credentials,
        method,
        orgId: actor.org.id,
        projectId,
        version: AppConnection.CURRENT_VERSION,
        projectType
      } as TAppConnectionConfig,
      { gatewayId, gatewayPoolId }
    );

    // Revokes what the new rotation replaced. Run only after commit.
    let revokeReplacedCredential: (() => Promise<void>) | undefined;

    // First use of a data key creates it under advisory locks. Do it up front so we don't hold them through the
    // rotation's provider call inside the create tx.
    if (isAutoRotationEnabled && rotation) {
      await prepareDataKey(this.kmsDataKeyService, scope);
    }

    const createConnection = (connectionCredentials: TAppConnection["credentials"]) =>
      this.transactionRunner.run(async ({ stores, tx }) => {
        const txDataKeyService = this.kmsDataKeyService.within(tx);

        const encryptedCredentials = await encryptJson(txDataKeyService, scope, connectionCredentials);
        const encryptedConfiguration = configuration ? await encryptJson(txDataKeyService, scope, configuration) : null;

        const created = await stores.appConnectionStore.insert(
          AppConnection.create({
            ...params,
            provider: app,
            method,
            scope,
            route: GatewayRoute.of({ gatewayId, gatewayPoolId }),
            encryptedCredentials,
            encryptedConfiguration,
            isAutoRotationEnabled
          })
        );

        if (isAutoRotationEnabled && rotation) {
          const createdRotation = await createCredentialRotation(this.rotationChangeDeps(stores, tx), {
            connectionId: created.id,
            ...rotation
          });
          revokeReplacedCredential = createdRotation.postCommitCallback;
        }

        if (usesGitHubApp) {
          await stores.appConnectionStore.linkGitHubApp(
            created.id,
            connectionMethod.gitHubAppIdIn(connectionCredentials) ?? null
          );
        }

        return created.toJSON();
      });

    let connection: TAppConnectionRaw;

    if (params.isPlatformManagedCredentials) {
      connection = await this.providers.transitionCredentialsToPlatform(
        {
          app,
          orgId: actor.org.id,
          credentials: validatedCredentials,
          method,
          gatewayId: validationGatewayId
        } as TAppConnectionConfig,
        (platformCredentials) => createConnection(platformCredentials)
      );
    } else {
      connection = await createConnection(validatedCredentials);
    }

    if (revokeReplacedCredential) await revokeReplacedCredential();

    return this.providers.withFederatedCredential({
      ...connection,
      credentialsHash: hashEncryptedCredentials(connection.encryptedCredentials),
      credentials: validatedCredentials,
      configuration
    } as TAppConnection);
  }

  async updateAppConnection(
    app: AppConnectionProvider,
    {
      connectionId,
      credentials,
      configuration,
      gatewayId,
      gatewayPoolId,
      isAutoRotationEnabled,
      rotation,
      ...params
    }: TUpdateAppConnectionDTO,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) {
    GatewayRoute.assertSingleTarget({ gatewayId, gatewayPoolId });
    const connection = await this.getVisible(connectionId, actor, scope);

    await enterpriseAppCheck(
      this.licenseService,
      connection.provider,
      actor.org.id,
      "Failed to update app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    );

    const orgPermission = await this.orgPermissionService.getOrgPermission({ actor, orgId: connection.orgId });
    await this.connectionPermissions.assert("Edit", connection, actor, orgPermission);
    connection.assertProvider(app);

    const currentRoute = connection.route;

    if (gatewayId !== undefined && gatewayId !== currentRoute.gatewayId) {
      orgPermission.assert({
        action: OrgPermissionGatewayActions.AttachGateways,
        subject: OrgPermissionSubjects.Gateway
      });

      if (gatewayId) {
        await this.assertPlanAllowsGateways(actor.org.id);
        await this.assertGatewayAttachable(gatewayId, actor.org.id);
      }
    }

    const route = currentRoute.withRequested({ gatewayId, gatewayPoolId });

    if (route.gatewayPoolId && gatewayPoolId && gatewayPoolId !== currentRoute.gatewayPoolId) {
      await this.gateway.gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: route.gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }

    connection.assertCredentialsEditable({
      hasCredentials: Boolean(credentials),
      isPlatformManagedCredentials: params.isPlatformManagedCredentials
    });

    const { method, name, connectionMethod } = connection;
    const { usesGitHubApp, handsCredentialsToGateway, providerName } = connectionMethod;
    const { validatesGatewayAsCredentials } = connection.planReroute(route, { hasCredentials: Boolean(credentials) });

    let credentialsInput = credentials;
    if (validatesGatewayAsCredentials && !credentialsInput) {
      credentialsInput = {} as TUpdateAppConnectionDTO["credentials"];
    }

    let updatedCredentials: undefined | TAppConnection["credentials"];
    let validationGatewayId: string | null | undefined = route.gatewayId;

    if (credentialsInput) {
      // Only when an app is explicitly picked, so existing connections (gitHubAppId undefined) stay editable.
      if (usesGitHubApp && connection.projectId) {
        const requestedGitHubAppId = connectionMethod.gitHubAppIdIn(credentials);
        if (requestedGitHubAppId) await this.assertMayUseGitHubApp(requestedGitHubAppId, actor.org.id, orgPermission);
      }

      let credentialsToValidate = credentialsInput;

      if (usesGitHubApp && connectionMethod.gitHubAppIdIn(credentialsInput) === undefined) {
        const existingGitHubAppId = connectionMethod.gitHubAppIdIn(await this.decryptCredentials(connection));
        if (existingGitHubAppId) {
          credentialsToValidate = { ...credentialsInput, gitHubAppId: existingGitHubAppId } as typeof credentialsInput;
        }
      }

      if (
        !VALIDATE_APP_CONNECTION_CREDENTIALS_SCHEMA_MAP[app].safeParse({ method, credentials: credentialsToValidate })
          .success
      ) {
        throw new RuleViolationError({
          message: `Invalid credential format for ${providerName} Connection with method ${getAppConnectionMethodName(method as TAppConnection["method"], app)}`
        });
      }

      const projectType = connection.projectId
        ? (await this.projectsService.findProject(connection.projectId))?.type
        : undefined;

      const validated = await this.validate(
        {
          app,
          orgId: actor.org.id,
          projectId: connection.projectId,
          connection: { id: connection.id, name },
          version: connection.version,
          credentials: credentialsToValidate,
          method,
          projectType
        } as TAppConnectionConfig,
        route
      );
      updatedCredentials = validated.credentials;
      validationGatewayId = validated.gatewayId;

      if (!updatedCredentials) {
        throw new RuleViolationError({ message: "Unable to validate connection - check credentials" });
      }

      if (connectionMethod.isBoundToExternalAccount) {
        connectionMethod.assertSameExternalAccount(await this.decryptCredentials(connection), updatedCredentials);
      }
    }

    // Revokes what the new rotation replaced. Run only after commit.
    let revokeReplacedCredential: (() => Promise<void>) | undefined;

    const existingRotation = await this.stores.credentialRotationStore.findByConnectionId(connectionId);

    AppConnection.assertCredentialsForPlatform({
      hasCredentials: Boolean(updatedCredentials),
      isPlatformManagedCredentials: params.isPlatformManagedCredentials
    });

    const updatedConnection = await this.transactionRunner.run(async ({ stores, tx }) => {
      const txDataKeyService = this.kmsDataKeyService.within(tx);
      const encryptCredentials = (connectionCredentials: TAppConnection["credentials"]) =>
        encryptJson(txDataKeyService, connection, connectionCredentials);

      const saveConnection = async (
        connectionCredentials: TAppConnection["credentials"] | undefined,
        { platformManaged }: { platformManaged: boolean }
      ) => {
        if (connectionCredentials && platformManaged) {
          connection.handCredentialsToPlatform(await encryptCredentials(connectionCredentials));
        } else if (connectionCredentials) {
          connection.replaceCredentials(await encryptCredentials(connectionCredentials));
        }

        if (configuration !== undefined) {
          connection.replaceConfiguration(
            configuration ? await encryptJson(txDataKeyService, connection, configuration) : null
          );
        }

        connection.reroute({ gatewayId, gatewayPoolId });
        connection.describe({ name: params.name, description: params.description });
        if (params.isPlatformManagedCredentials === false) connection.keepCredentialsUserManaged();

        const saved = await stores.appConnectionStore.save(connection);
        if (!saved) throw notFound(connectionId);
        return saved.toJSON();
      };

      if (handsCredentialsToGateway) {
        await stores.appConnectionStore.lockForUpdate(connectionId);
        const current = await stores.appConnectionStore.findById(connectionId);
        if (!current) throw notFound(connectionId);
        connection.assertRouteUnchangedIn(current);
      }

      // New creds end the rotation that issued the old ones, before we replace them.
      if (credentials && existingRotation) {
        await updateCredentialRotation(stores, { connectionId, isAutoRotationEnabled: false }, this.rotationTiming);
      }

      let saved: TAppConnectionRaw;
      if (params.isPlatformManagedCredentials) {
        saved = await this.providers.transitionCredentialsToPlatform(
          {
            app,
            orgId: actor.org.id,
            credentials: updatedCredentials,
            method,
            gatewayId: validationGatewayId
          } as TAppConnectionConfig,
          (platformCredentials) => saveConnection(platformCredentials, { platformManaged: true })
        );
      } else {
        saved = await saveConnection(updatedCredentials, { platformManaged: false });
      }

      if (updatedCredentials && usesGitHubApp) {
        await stores.appConnectionStore.linkGitHubApp(
          connectionId,
          connectionMethod.gitHubAppIdIn(updatedCredentials) ?? null
        );
      }

      revokeReplacedCredential = await this.applyRotationChange(
        connectionId,
        { hasNewCredentials: Boolean(credentials), isAutoRotationEnabled, rotation, existingRotation },
        stores,
        tx
      );

      return saved;
    });

    if (revokeReplacedCredential) await revokeReplacedCredential();

    return this.providers.withFederatedCredential(
      await decryptAppConnection(updatedConnection, this.kmsDataKeyService)
    );
  }

  async deleteAppConnection(
    provider: AppConnectionProvider,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) {
    const connection = await this.getVisible(connectionId, actor, scope);
    await this.connectionPermissions.assert("Delete", connection, actor);
    connection.assertProvider(provider);

    // Leave the installation and GitHub App alone: other connections reuse them and they're managed elsewhere.
    const deleted = await this.transactionRunner.run(async ({ stores }) => {
      await stores.appConnectionStore.lockForUpdate(connectionId);

      if (provider === AppConnectionProvider.SentinelOne) {
        const templateNames = await stores.connectionUsageStore.findDevicePostureTemplateNames(connectionId);
        if (templateNames.length) {
          throw new RuleViolationError({
            message: `Cannot delete this App Connection because the PAM account template${templateNames.length === 1 ? "" : "s"} ${templateNames.join(", ")} check devices with it. Remove it from their Require Device Posture settings first.`
          });
        }
      }

      // Use the stored ID, not the request's spelling: these match it as text inside JSON.
      if (await stores.connectionUsageStore.hasExternalCaValidatingThrough(connection.id)) {
        throw new RuleViolationError({
          message:
            "Cannot delete this App Connection because one or more external certificate authorities validate domains in DNS zones linked through it. Remove those DNS zones from the certificate authorities first."
        });
      }

      const pendingRequestIds = await stores.connectionUsageStore.findPendingCertificateRequestIdsValidatingThrough(
        connection.id,
        PENDING_DCV_REQUESTS_SHOWN + 1
      );
      if (pendingRequestIds.length) {
        const shownIds = pendingRequestIds.slice(0, PENDING_DCV_REQUESTS_SHOWN).join(", ");
        throw new RuleViolationError({
          message: `Cannot delete this App Connection because ${pendingRequestIds.length === 1 ? "a pending certificate request still has" : "pending certificate requests still have"} DNS validation records created through it (${shownIds}${pendingRequestIds.length > PENDING_DCV_REQUESTS_SHOWN ? ", and more" : ""}). Wait for them to be issued or fail, or cancel them, then try again.`
        });
      }

      return stores.appConnectionStore.delete(connection);
    });

    if (!deleted) throw notFound(connectionId);
    return await this.reveal(deleted);
  }

  async triggerCredentialRotation(
    { app, connectionId }: { app: AppConnectionProvider; connectionId: string },
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) {
    const connection = await this.getVisible(connectionId, actor, scope);
    connection.assertProvider(app);
    await this.connectionPermissions.assert("RotateCredentials", connection, actor);

    return this.credentialRotationService.triggerRotation({ connectionId });
  }

  within(tx: TTransaction): TAppConnectionsTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      countInOrgTree: (rootOrgId) => runner.run(({ stores }) => stores.appConnectionStore.countInOrgTree(rootOrgId)),
      countByProject: (projectId) => runner.run(({ stores }) => stores.appConnectionStore.countByProject(projectId))
    };
  }

  // Runs before any permission or provider check so a connection outside the org/project looks just like a missing one.
  private async getVisible(connectionId: string, actor: TActorContext, scope?: TAppConnectionScope) {
    const connection = await this.stores.appConnectionStore.findById(connectionId);
    if (!connection?.isVisibleIn(actor.org.id, scope)) throw notFound(connectionId);
    return connection;
  }

  private async listReadableInProject(actor: TActorContext, projectId: string, provider?: AppConnectionProvider) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert(projectConnectionCheck("Read"));

    return (await this.stores.appConnectionStore.listWithDetails({ projectId, provider })).filter((listing) =>
      permission.can(projectConnectionCheck("Read", listing.connection.id))
    );
  }

  private async listReadableInOrg(actor: TActorContext, provider?: AppConnectionProvider) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert(orgConnectionCheck("Read"));

    return (await this.stores.appConnectionStore.listWithDetails({ orgId: actor.org.id, provider })).filter((listing) =>
      permission.can(orgConnectionCheck("Read", listing.connection.id))
    );
  }

  // In a project, only actors who can connect org connections may use an org GitHub App. Everyone else gets the
  // project's own apps and the instance's shared one.
  private async assertMayUseGitHubApp(gitHubAppId: string, orgId: string, orgPermission: OrgPermission) {
    const gitHubApp = await this.legacyPorts.get().gitHubAppDAL.findOne({ id: gitHubAppId, orgId });
    if (gitHubApp && !gitHubApp.projectId) {
      orgPermission.assert(orgConnectionCheck("Connect"));
    }
  }

  private async assertPlanAllowsGateways(orgId: string) {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.Gateway)) throw new RuleViolationError({ message: GATEWAY_PLAN_MESSAGE });
  }

  // Validation only dials and reads, so retrying on another pool member is safe.
  private async validate(
    config: TAppConnectionConfig,
    route: { gatewayId?: string | null; gatewayPoolId?: string | null }
  ) {
    const runValidation = (gatewayId: string | null | undefined) =>
      this.providers.validateCredentials({ ...config, gatewayId } as TAppConnectionConfig);

    if (route.gatewayPoolId) {
      const outcome = await this.gateway.gatewayRoutingService.runWithPoolFailover(
        { poolId: route.gatewayPoolId, ...this.providers.gatewayPoolFilter(config.app, config.method) },
        runValidation
      );
      return { credentials: outcome.result, gatewayId: outcome.gatewayId };
    }

    return { credentials: await runValidation(route.gatewayId), gatewayId: route.gatewayId };
  }

  private async applyRotationChange(
    connectionId: string,
    request: TRotationChangeRequest,
    stores: TAppConnectionsStores,
    tx: TTransaction
  ): Promise<(() => Promise<void>) | undefined> {
    const change = planRotationChange(request);
    switch (change.kind) {
      case "pause":
        await updateCredentialRotation(stores, { connectionId, isAutoRotationEnabled: false }, this.rotationTiming);
        return undefined;
      case "resume":
        await updateCredentialRotation(
          stores,
          { connectionId, isAutoRotationEnabled: true, ...change.schedule },
          this.rotationTiming
        );
        return undefined;
      case "reschedule":
        await updateCredentialRotation(stores, { connectionId, ...change.schedule }, this.rotationTiming);
        return undefined;
      case "create": {
        const created = await createCredentialRotation(this.rotationChangeDeps(stores, tx), {
          connectionId,
          rotationInterval: change.rotationInterval,
          rotateAtUtc: change.rotateAtUtc
        });
        await enableAutoRotation(stores, connectionId);
        return created.postCommitCallback;
      }
      default:
        return undefined;
    }
  }

  private decryptCredentials(connection: AppConnection) {
    return decryptJson<TAppConnection["credentials"]>(
      this.kmsDataKeyService,
      connection,
      connection.encryptedCredentials
    );
  }

  private async reveal(connection: AppConnection) {
    return this.providers.withFederatedCredential(
      await decryptAppConnection(connection.toJSON(), this.kmsDataKeyService)
    );
  }

  private async requireProjectType(projectId: string) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    return project.type;
  }
}
