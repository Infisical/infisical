import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { getMissingGatewayMessage } from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermission,
  OrgPermissionAppConnectionActions,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSub,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";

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
import { GatewayRoute } from "../../models/gateway-route";
import { TCredentialRotationService } from "../credential-rotation/service";
import {
  TAppConnectionsStores,
  TConnectionProviderRegistry,
  TCredentialRotationProviders,
  TGatewayServices
} from "../dependencies";
import {
  decryptAppConnectionCredentials,
  encryptAppConnectionConfiguration,
  encryptAppConnectionCredentials
} from "../helpers/app-connection-credential-cipher";
import { AppConnectionsDependents } from "../helpers/app-connections-dependents";
import {
  createCredentialRotation,
  TCredentialRotationChangeDeps,
  updateCredentialRotation
} from "../helpers/credential-rotation-changes";
import { decryptAppConnection, hashEncryptedCredentials } from "../helpers/decrypt-app-connection";
import { enterpriseAppCheck } from "../helpers/enterprise-app-check";
import { LegacyPorts } from "../helpers/legacy-ports";
import { groupConnectionUsageByProject, TConnectionProjectUsage } from "./connection-usage";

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

type TAction = "Read" | "Edit" | "Delete" | "RotateCredentials";
type TRotationSchedule = { hours: number; minutes: number };

const isDatabaseError = (error: unknown, code: DatabaseErrorCode): error is DatabaseError =>
  error instanceof DatabaseError && (error.error as { code?: string })?.code === code;

const notFound = (connectionId: string) =>
  new EntityNotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

const gitHubAppIdOf = (credentials: unknown) => (credentials as { gitHubAppId?: string | null }).gitHubAppId;

// FKs that block a delete, and what the admin has to change to unblock it.
const DELETE_BLOCKERS: Record<string, string> = {
  approval_policy_auto_approval_inputs_connectionid_foreign:
    "Cannot delete this App Connection because one or more approval policies use it in their auto-approval rules. Remove it from those rules first.",
  approval_policy_auto_approval_conditions_connectionid_foreign:
    "Cannot delete this App Connection because one or more approval policies use it in their auto-approval rules. Remove it from those rules first.",
  auto_approval_condition_contexts_connectionid_foreign:
    "Cannot delete this App Connection because one or more approval policies use it in their auto-approval rules. Remove it from those rules first.",
  organizations_aiconnectionid_foreign:
    "Cannot delete this App Connection because the organization's AI features use it. Change the connection under Organization Settings > General > Model Selection first.",
  certificate_authority_secret_appconnectionid_foreign:
    "Cannot delete this App Connection because a certificate authority signs with an AWS KMS key reached through it. Delete that certificate authority first.",
  pki_microsoft_autoenrollment_configs_appconnectionid_foreign:
    "Cannot delete this App Connection because Microsoft Autoenrollment on an application's certificate profile looks up computers through it. Turn off Microsoft Autoenrollment there, or pick another LDAP connection, first."
};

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
  findAppConnectionUsageById(
    provider: AppConnectionProvider,
    connectionId: string,
    actor: TActorContext
  ): Promise<TConnectionProjectUsage[]>;
  triggerCredentialRotation(
    dto: { app: AppConnectionProvider; connectionId: string },
    actor: TActorContext,
    scope?: TAppConnectionScope
  ): Promise<void>;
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
    private readonly dependents: AppConnectionsDependents
  ) {}

  private rotationChangeDeps(stores: TAppConnectionsStores, tx: TTransaction): TCredentialRotationChangeDeps {
    const { gatewayConnectionService, gatewayRoutingService } = this.gateway;
    return {
      stores,
      dataKeyService: this.kmsDataKeyService.within(tx),
      rotationProviders: this.rotationProviders,
      providerServices: { gatewayConnectionService, gatewayRoutingService }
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
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
        .map((listing) => decryptAppConnection(listing, this.kmsDataKeyService))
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
    await this.assertMay("Read", connection, actor);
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

    await this.assertMay("Read", connection, actor);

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
      permission.assert({
        action: ProjectPermissionAppConnectionActions.Create,
        subject: ProjectPermissionSub.AppConnections
      });

      if (projectType && productConnectionCatalog.refusesOnCreate(app, projectType)) {
        const supported = (await this.providers.listOptions(projectType)).map((option) => option.name);
        throw new RuleViolationError({
          message: `${APP_CONNECTION_NAME_MAP[app]} Connections can't be used in this project. It supports: ${supported.join(", ")}.`
        });
      }
    } else {
      orgPermission.assert({
        action: OrgPermissionAppConnectionActions.Create,
        subject: OrgPermissionSubjects.AppConnections
      });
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
      const gitHubAppId = gitHubAppIdOf(credentials);
      if (gitHubAppId) await this.assertMayUseGitHubApp(gitHubAppId, actor.org.id, orgPermission);
    }

    const scope = ConnectionScope.of({ orgId: actor.org.id, projectId });

    const { credentials: validatedCredentials, gatewayId: validationGatewayId } = await this.validate(
      { app, credentials, method, orgId: actor.org.id, projectId, version: 2, projectType } as TAppConnectionConfig,
      { gatewayId, gatewayPoolId },
      actor
    );

    // Revokes what the new rotation replaced. Run only after commit.
    let revokeReplacedCredential: (() => Promise<void>) | undefined;

    // First use of a data key creates it under advisory locks. Do it up front so we don't hold them through the
    // rotation's provider call inside the create tx.
    if (isAutoRotationEnabled && rotation) {
      await this.kmsDataKeyService.createCipherPairWithDataKey(scope.dataKey());
    }

    try {
      const createConnection = (connectionCredentials: TAppConnection["credentials"]) =>
        this.transactionRunner.run(async ({ stores, tx }) => {
          const txDataKeyService = this.kmsDataKeyService.within(tx);

          const encryptedCredentials = await encryptAppConnectionCredentials({
            credentials: connectionCredentials,
            scope,
            kmsDataKeyService: txDataKeyService
          });

          const encryptedConfiguration = await encryptAppConnectionConfiguration({
            configuration,
            scope,
            kmsDataKeyService: txDataKeyService
          });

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
            await stores.appConnectionStore.linkGitHubApp(created.id, gitHubAppIdOf(connectionCredentials) ?? null);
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
    } catch (error) {
      throw this.explainWriteFailure(error, params.name);
    }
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
    await this.assertMay("Edit", connection, actor, orgPermission);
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

    const { method, name } = connection;
    const { usesGitHubApp, handsCredentialsToGateway, providerName } = connection.connectionMethod;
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
        const requestedGitHubAppId = gitHubAppIdOf(credentials);
        if (requestedGitHubAppId) await this.assertMayUseGitHubApp(requestedGitHubAppId, actor.org.id, orgPermission);
      }

      let credentialsToValidate = credentialsInput;

      if (usesGitHubApp && gitHubAppIdOf(credentialsInput) === undefined) {
        const existingGitHubAppId = gitHubAppIdOf(await this.decryptCredentials(connection));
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
        route,
        actor
      );
      updatedCredentials = validated.credentials;
      validationGatewayId = validated.gatewayId;

      if (!updatedCredentials) {
        throw new RuleViolationError({ message: "Unable to validate connection - check credentials" });
      }

      await this.assertSameExternalAccount(connection, updatedCredentials);
    }

    try {
      // Revokes what the new rotation replaced. Run only after commit.
      let revokeReplacedCredential: (() => Promise<void>) | undefined;

      const existingRotation = await this.stores.credentialRotationStore.findByConnectionId(connectionId);

      // Going platform managed needs the creds re-confirmed in the same request.
      if (params.isPlatformManagedCredentials && !updatedCredentials) {
        throw new RuleViolationError({
          message: "Credentials required to transition to platform managed credentials"
        });
      }

      const updatedConnection = await this.transactionRunner.run(async ({ stores, tx }) => {
        const txDataKeyService = this.kmsDataKeyService.within(tx);
        const encryptCredentials = (connectionCredentials: TAppConnection["credentials"]) =>
          encryptAppConnectionCredentials({
            credentials: connectionCredentials,
            scope: connection.scope,
            kmsDataKeyService: txDataKeyService
          });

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
              await encryptAppConnectionConfiguration({
                configuration,
                scope: connection.scope,
                kmsDataKeyService: txDataKeyService
              })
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
          await updateCredentialRotation(stores, { connectionId, isAutoRotationEnabled: false });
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
          await stores.appConnectionStore.linkGitHubApp(connectionId, gitHubAppIdOf(updatedCredentials) ?? null);
        }

        revokeReplacedCredential = await this.applyRotationChange(
          { connectionId, hasNewCredentials: Boolean(credentials), isAutoRotationEnabled, rotation, existingRotation },
          stores,
          tx
        );

        return saved;
      });

      if (revokeReplacedCredential) await revokeReplacedCredential();

      return this.providers.withFederatedCredential(
        await decryptAppConnection(updatedConnection, this.kmsDataKeyService)
      );
    } catch (error) {
      throw this.explainWriteFailure(error, params.name);
    }
  }

  async deleteAppConnection(
    provider: AppConnectionProvider,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) {
    const connection = await this.getVisible(connectionId, actor, scope);
    await this.assertMay("Delete", connection, actor);
    connection.assertProvider(provider);

    // Leave the installation and GitHub App alone: other connections reuse them and they're managed elsewhere.
    try {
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
    } catch (error) {
      if (isDatabaseError(error, DatabaseErrorCode.ForeignKeyViolation)) {
        const { constraint } = error.error as { constraint?: string };
        throw new RuleViolationError({
          message:
            (constraint && DELETE_BLOCKERS[constraint]) ||
            "Cannot delete App Connection with existing connections. Remove all existing connections and try again."
        });
      }
      throw error;
    }
  }

  async findAppConnectionUsageById(provider: AppConnectionProvider, connectionId: string, actor: TActorContext) {
    const connection = await this.getVisible(connectionId, actor);

    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: connection.orgId });
    permission.assert({
      action: OrgPermissionAppConnectionActions.Read,
      subject: OrgPermissionSubjects.AppConnections
    });

    connection.assertProvider(provider);

    return groupConnectionUsageByProject(await this.stores.connectionUsageStore.findUsage(connectionId));
  }

  async triggerCredentialRotation(
    { app, connectionId }: { app: AppConnectionProvider; connectionId: string },
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) {
    const connection = await this.getVisible(connectionId, actor, scope);
    connection.assertProvider(app);
    await this.assertMay("RotateCredentials", connection, actor);

    return this.credentialRotationService.triggerRotation({ connectionId });
  }

  // Runs before any permission or provider check so a connection outside the org/project looks just like a missing one.
  private async getVisible(connectionId: string, actor: TActorContext, scope?: TAppConnectionScope) {
    const connection = await this.stores.appConnectionStore.findById(connectionId);
    if (!connection?.isVisibleIn(actor.org.id, scope)) throw notFound(connectionId);
    return connection;
  }

  private async assertMay(
    action: TAction,
    connection: AppConnection,
    actor: TActorContext,
    orgPermission?: OrgPermission
  ) {
    const fields = { connectionId: connection.id };

    if (connection.projectId) {
      const permission = await this.projectPermissionService.getProjectPermission({
        actor,
        projectId: connection.projectId
      });
      permission.assert({
        action: ProjectPermissionAppConnectionActions[action],
        subject: ProjectPermissionSub.AppConnections,
        fields
      });
      return;
    }

    const permission =
      orgPermission ?? (await this.orgPermissionService.getOrgPermission({ actor, orgId: connection.orgId }));
    permission.assert({
      action: OrgPermissionAppConnectionActions[action],
      subject: OrgPermissionSubjects.AppConnections,
      fields
    });
  }

  private async listReadableInProject(actor: TActorContext, projectId: string, provider?: AppConnectionProvider) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionAppConnectionActions.Read,
      subject: ProjectPermissionSub.AppConnections
    });

    return (await this.stores.appConnectionStore.listWithDetails({ projectId, provider })).filter((listing) =>
      permission.can({
        action: ProjectPermissionAppConnectionActions.Read,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId: listing.id }
      })
    );
  }

  private async listReadableInOrg(actor: TActorContext, provider?: AppConnectionProvider) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionAppConnectionActions.Read,
      subject: OrgPermissionSubjects.AppConnections
    });

    return (await this.stores.appConnectionStore.listWithDetails({ orgId: actor.org.id, provider })).filter((listing) =>
      permission.can({
        action: OrgPermissionAppConnectionActions.Read,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId: listing.id }
      })
    );
  }

  // In a project, only actors who can connect org connections may use an org GitHub App. Everyone else gets the
  // project's own apps and the instance's shared one.
  private async assertMayUseGitHubApp(gitHubAppId: string, orgId: string, orgPermission: OrgPermission) {
    const gitHubApp = await this.legacyPorts.get().gitHubAppDAL.findOne({ id: gitHubAppId, orgId });
    if (gitHubApp && !gitHubApp.projectId) {
      orgPermission.assert({
        action: OrgPermissionAppConnectionActions.Connect,
        subject: OrgPermissionSubjects.AppConnections
      });
    }
  }

  private async assertPlanAllowsGateways(orgId: string) {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.Gateway)) throw new RuleViolationError({ message: GATEWAY_PLAN_MESSAGE });
  }

  // Validation only dials and reads, so retrying on another pool member is safe.
  private async validate(
    config: TAppConnectionConfig,
    route: { gatewayId?: string | null; gatewayPoolId?: string | null },
    actor: TActorContext
  ) {
    const runValidation = (gatewayId: string | null | undefined) =>
      this.providers.validateCredentials({ ...config, gatewayId } as TAppConnectionConfig, actor.principal.id);

    if (route.gatewayPoolId) {
      const outcome = await this.gateway.gatewayRoutingService.runWithPoolFailover(
        { poolId: route.gatewayPoolId, ...this.providers.gatewayPoolFilter(config.app, config.method) },
        runValidation
      );
      return { credentials: outcome.result, gatewayId: outcome.gatewayId as string | null | undefined };
    }

    return { credentials: await runValidation(route.gatewayId), gatewayId: route.gatewayId };
  }

  // Some connections are tied to the account they were created for, and new creds have to stay in it.
  private async assertSameExternalAccount(
    connection: AppConnection,
    updatedCredentials: TAppConnection["credentials"]
  ) {
    // Switching accounts would strand rotated keys: Stripe 404s a delete for an unknown key, rotation reads that as
    // already retired, and the old account's keys stay live with no way to revoke them.
    if (connection.provider === AppConnectionProvider.Stripe) {
      const existingAccountId = ((await this.decryptCredentials(connection)) as { accountId?: string }).accountId;
      const updatedAccountId = (updatedCredentials as { accountId?: string }).accountId;

      if (existingAccountId && updatedAccountId !== existingAccountId) {
        throw new RuleViolationError({
          message: `This connection is bound to Stripe account ${existingAccountId}, but the app was authorized on account ${updatedAccountId}. Reconnect using the same account, or create a new connection for ${updatedAccountId}.`
        });
      }
    }

    // Rules store this workspace's team keys and statuses, so another workspace's key would silently stop matching.
    if (connection.provider === AppConnectionProvider.Linear) {
      const existing = (await this.decryptCredentials(connection)) as {
        workspaceId?: string;
        workspaceUrlKey?: string;
      };
      const updated = updatedCredentials as { workspaceId?: string; workspaceUrlKey?: string };

      if (existing.workspaceId && updated.workspaceId !== existing.workspaceId) {
        throw new RuleViolationError({
          message: `This connection is for the Linear workspace ${existing.workspaceUrlKey ?? existing.workspaceId}, but the new API key belongs to ${updated.workspaceUrlKey ?? "another workspace"}. Use a key from the same workspace, or create a new connection for the other one.`
        });
      }
    }
  }

  private async applyRotationChange(
    change: {
      connectionId: string;
      hasNewCredentials: boolean;
      isAutoRotationEnabled?: boolean;
      rotation?: { rotationInterval?: number; rotateAtUtc?: TRotationSchedule };
      existingRotation: { rotationInterval: number; rotateAtUtc: TRotationSchedule } | null;
    },
    stores: TAppConnectionsStores,
    tx: TTransaction
  ): Promise<(() => Promise<void>) | undefined> {
    const { connectionId, hasNewCredentials, isAutoRotationEnabled, rotation, existingRotation } = change;
    // New creds tore the rotation down before the save, so restart it on the requested or previous schedule.
    const restart = () =>
      updateCredentialRotation(stores, {
        connectionId,
        isAutoRotationEnabled: true,
        rotationInterval: rotation?.rotationInterval ?? existingRotation!.rotationInterval,
        rotateAtUtc: rotation?.rotateAtUtc ?? existingRotation!.rotateAtUtc
      });

    if (isAutoRotationEnabled === undefined && !rotation) {
      if (hasNewCredentials && existingRotation) await restart();
      return undefined;
    }

    if (isAutoRotationEnabled === false) {
      // Keep the schedule, just stop running it. New creds already stopped it.
      if (!hasNewCredentials && existingRotation) {
        await updateCredentialRotation(stores, { connectionId, isAutoRotationEnabled: false });
      }
      return undefined;
    }

    if (hasNewCredentials && existingRotation) {
      await restart();
      return undefined;
    }

    if (existingRotation && isAutoRotationEnabled === true) {
      await updateCredentialRotation(stores, { connectionId, isAutoRotationEnabled: true, ...rotation });
      return undefined;
    }

    if (!existingRotation && isAutoRotationEnabled && rotation) {
      if (!rotation.rotationInterval || !rotation.rotateAtUtc) {
        throw new RuleViolationError({ message: "Rotation interval and schedule are required when enabling rotation" });
      }
      const created = await createCredentialRotation(this.rotationChangeDeps(stores, tx), {
        connectionId,
        rotationInterval: rotation.rotationInterval,
        rotateAtUtc: rotation.rotateAtUtc
      });
      await stores.appConnectionStore.setAutoRotation(connectionId, true);
      return created.postCommitCallback;
    }

    if (existingRotation && rotation) {
      await updateCredentialRotation(stores, { connectionId, ...rotation });
    }
    return undefined;
  }

  private decryptCredentials(connection: AppConnection) {
    return decryptAppConnectionCredentials({
      scope: connection.scope,
      encryptedCredentials: connection.encryptedCredentials,
      kmsDataKeyService: this.kmsDataKeyService
    });
  }

  private async reveal(connection: AppConnection) {
    return this.providers.withFederatedCredential(
      await decryptAppConnection(connection.toJSON(), this.kmsDataKeyService)
    );
  }

  private async requireProjectType(projectId: string) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new RuleViolationError({ message: `Could not find project with ID ${projectId}` });
    return project.type;
  }

  // eslint-disable-next-line class-methods-use-this
  private explainWriteFailure(error: unknown, name?: string) {
    if (isDatabaseError(error, DatabaseErrorCode.UniqueViolation)) {
      return new RuleViolationError({ message: `An App Connection with the name "${name}" already exists` });
    }
    // The only FK a write can break is the GitHub App link, if the app got deleted meanwhile.
    if (isDatabaseError(error, DatabaseErrorCode.ForeignKeyViolation)) {
      return new RuleViolationError({ message: "The selected GitHub App no longer exists. Please try again." });
    }
    return error;
  }
}
