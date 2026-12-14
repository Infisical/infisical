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
import { crypto } from "@app/lib/crypto/cryptography";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";

import { AppConnection } from "../../models/app-connection";
import {
  decryptAppConnectionCredentials,
  encryptAppConnectionConfiguration,
  encryptAppConnectionCredentials
} from "../../models/app-connection-credential-cipher";
import { VALIDATE_APP_CONNECTION_CREDENTIALS_SCHEMA_MAP } from "../../models/app-connection-credential-schema-map";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import {
  isGatewayAuthenticatedConnectionMethod,
  requiresCredentialsOnGatewayChange,
  requiresGateway
} from "../../models/app-connection-rules";
import {
  TAppConnection,
  TAppConnectionConfig,
  TAppConnectionRaw,
  TAppConnectionScope,
  TCreateAppConnectionDTO,
  TGetAppConnectionByNameDTO,
  TUpdateAppConnectionDTO
} from "../../models/app-connection-types";
import { ConnectionScope } from "../../models/connection-scope";
import { groupConnectionUsageByProject } from "../../models/connection-usage";
import { GatewayRoute } from "../../models/gateway-route";
import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
import { TCredentialRotationService } from "../credential-rotation/service";
import { TAppConnectionsStores, TConnectionProviderRegistry, TGatewayServices } from "../dependencies";
import { decryptAppConnection } from "../helpers/decrypt-app-connection";
import { enterpriseAppCheck } from "../helpers/enterprise-app-check";
import { LegacyPorts } from "../helpers/legacy-ports";

const PENDING_DCV_REQUESTS_SHOWN = 3;

const GATEWAY_PLAN_MESSAGE =
  "Your current plan does not support gateway usage with app connections. Please upgrade your plan or contact Infisical Sales for assistance.";

type TAction = "Read" | "Edit" | "Delete" | "RotateCredentials";
type TRotationSchedule = { hours: number; minutes: number };

const isDatabaseError = (error: unknown, code: DatabaseErrorCode): error is DatabaseError =>
  error instanceof DatabaseError && (error.error as { code?: string })?.code === code;

const notFound = (connectionId: string) =>
  new EntityNotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

const credentialsHash = (encryptedCredentials: Buffer) =>
  crypto.nativeCrypto.createHash("sha256").update(encryptedCredentials).digest("hex");

const gitHubAppIdOf = (credentials: unknown) => (credentials as { gitHubAppId?: string | null }).gitHubAppId;

const usesGitHubApp = (provider: AppConnectionProvider, method: string) =>
  provider === AppConnectionProvider.GitHub && method === GitHubConnectionMethod.App;

// The foreign keys that stop a delete, and what an admin has to change to release each.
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

export type TAppConnectionsService = Pick<
  AppConnectionsService,
  | "listAppConnections"
  | "findAppConnectionById"
  | "findAppConnectionByName"
  | "createAppConnection"
  | "updateAppConnection"
  | "deleteAppConnection"
  | "findAppConnectionUsageById"
  | "triggerCredentialRotation"
>;

/** Manages the connections themselves: who may create, change and delete them, and what a change has to prove. */
export class AppConnectionsService {
  constructor(
    private readonly stores: Omit<TAppConnectionsStores, "locks">,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly licenseService: TLicenseService,
    private readonly credentialRotationService: TCredentialRotationService,
    private readonly providers: TConnectionProviderRegistry,
    private readonly gateway: TGatewayServices,
    private readonly legacyPorts: LegacyPorts
  ) {}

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
    const ports = this.legacyPorts.get();

    if (requiresGateway(app, method) && !gatewayId && !gatewayPoolId) {
      throw new RuleViolationError({
        message: isGatewayAuthenticatedConnectionMethod(app, method)
          ? `${APP_CONNECTION_NAME_MAP[app]} Connections that use the ${getAppConnectionMethodName(method)} method authenticate as their gateway. Set gatewayId or gatewayPoolId.`
          : `${APP_CONNECTION_NAME_MAP[app]} Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it.`
      });
    }

    const orgPermission = await this.orgPermissionService.getOrgPermission({ actor });
    const projectType = projectId ? await this.getProjectType(projectId) : undefined;

    if (projectId) {
      const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert({
        action: ProjectPermissionAppConnectionActions.Create,
        subject: ProjectPermissionSub.AppConnections
      });

      if (projectType && ports.productConnectionCatalog.refusesOnCreate(app, projectType)) {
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

    if (usesGitHubApp(app, method) && projectId) {
      const gitHubAppId = gitHubAppIdOf(credentials);
      if (gitHubAppId) await this.assertMayUseGitHubApp(gitHubAppId, actor.org.id, orgPermission);
    }

    const scope = ConnectionScope.of({ orgId: actor.org.id, projectId });

    const { credentials: validatedCredentials, gatewayId: validationGatewayId } = await this.validate(
      { app, credentials, method, orgId: actor.org.id, projectId, version: 2, projectType } as TAppConnectionConfig,
      { gatewayId, gatewayPoolId },
      actor
    );

    // Revokes the credential the new rotation replaced, so it only runs after commit.
    let revokeReplacedCredential: (() => Promise<void>) | undefined;

    // A project or org's first use of its data key creates it under advisory locks. Inside the create transaction
    // those locks would be held through the rotation's call to the provider, so create the key first, on its own.
    if (isAutoRotationEnabled && rotation) {
      await this.kmsDataKeyService.createCipherPairWithDataKey(scope.dataKey());
    }

    try {
      const createConnection = (connectionCredentials: TAppConnection["credentials"]) =>
        this.transactionRunner.run(async ({ stores, tx }) => {
          const txDataKeyService = this.kmsDataKeyService.within(tx);

          const encryptedCredentials = await encryptAppConnectionCredentials({
            credentials: connectionCredentials,
            orgId: actor.org.id,
            kmsDataKeyService: txDataKeyService,
            projectId
          });

          const encryptedConfiguration = await encryptAppConnectionConfiguration({
            configuration,
            orgId: actor.org.id,
            kmsDataKeyService: txDataKeyService,
            projectId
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
            const createdRotation = await this.credentialRotationService.createRotation(
              { connectionId: created.id, ...rotation },
              tx
            );
            revokeReplacedCredential = createdRotation.postCommitCallback;
          }

          if (usesGitHubApp(app, method)) {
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
        credentialsHash: credentialsHash(connection.encryptedCredentials),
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
    const providerName = APP_CONNECTION_NAME_MAP[app];
    const isGatewayChanging = currentRoute.differsFrom(route);

    if (requiresGateway(app, method) && route.isDirect) {
      throw new RuleViolationError({
        message: isGatewayAuthenticatedConnectionMethod(app, method)
          ? `${providerName} Connection '${name}' uses the ${getAppConnectionMethodName(method as TAppConnection["method"])} method, which authenticates as its gateway. Select another gateway or gateway pool instead of removing it.`
          : `${providerName} Connection '${name}' needs a gateway to reach the service it connects to. Select another gateway or gateway pool instead of removing it.`
      });
    }

    let credentialsInput = credentials;
    // The gateway is this connection's credential, so a different one has to pass validation like new credentials.
    if (isGatewayAuthenticatedConnectionMethod(app, method) && !credentialsInput && isGatewayChanging) {
      credentialsInput = {} as TUpdateAppConnectionDTO["credentials"];
    }

    if (requiresCredentialsOnGatewayChange(app, method) && isGatewayChanging && !route.isDirect && !credentials) {
      throw new RuleViolationError({
        message: `${providerName} Connection '${name}' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again. Send the credentials in the same request.`
      });
    }

    let updatedCredentials: undefined | TAppConnection["credentials"];
    let validationGatewayId: string | null | undefined = route.gatewayId;

    if (credentialsInput) {
      // Only checked when the caller explicitly selects an app: merged-in existing credentials
      // (gitHubAppId undefined) keep already-configured connections editable.
      if (usesGitHubApp(app, method) && connection.projectId) {
        const requestedGitHubAppId = gitHubAppIdOf(credentials);
        if (requestedGitHubAppId) await this.assertMayUseGitHubApp(requestedGitHubAppId, actor.org.id, orgPermission);
      }

      let credentialsToValidate = credentialsInput;

      if (usesGitHubApp(app, method) && gitHubAppIdOf(credentialsInput) === undefined) {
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

      const projectType = connection.projectId ? await this.getProjectType(connection.projectId) : undefined;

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
      // Revokes the credential the new rotation replaced, so it only runs after commit.
      let revokeReplacedCredential: (() => Promise<void>) | undefined;

      const existingRotation = await this.credentialRotationService.getRotationByConnectionId(connectionId);

      // Platform management needs the credentials confirmed again in the same request.
      if (params.isPlatformManagedCredentials && !updatedCredentials) {
        throw new RuleViolationError({
          message: "Credentials required to transition to platform managed credentials"
        });
      }

      const updatedConnection = await this.transactionRunner.run(async ({ stores, tx }) => {
        const saveConnection = async (connectionCredentials: TAppConnection["credentials"] | undefined) => {
          const txDataKeyService = this.kmsDataKeyService.within(tx);

          if (connectionCredentials) {
            connection.replaceCredentials(
              await encryptAppConnectionCredentials({
                credentials: connectionCredentials,
                orgId: actor.org.id,
                kmsDataKeyService: txDataKeyService,
                projectId: connection.projectId
              })
            );
          }

          if (configuration !== undefined) {
            connection.replaceConfiguration(
              await encryptAppConnectionConfiguration({
                configuration,
                orgId: actor.org.id,
                kmsDataKeyService: txDataKeyService,
                projectId: connection.projectId
              })
            );
          }

          connection.reroute({ gatewayId, gatewayPoolId });
          connection.describe(params);

          const saved = await stores.appConnectionStore.save(connection);
          if (!saved) throw notFound(connectionId);
          return saved.toJSON();
        };

        if (requiresCredentialsOnGatewayChange(app, method)) {
          await stores.appConnectionStore.lockForUpdate(connectionId);
          const current = await stores.appConnectionStore.findById(connectionId);
          if (!current) throw notFound(connectionId);
          if (currentRoute.differsFrom(current.route)) {
            throw new RuleViolationError({
              message: `${providerName} Connection '${name}' moved to another gateway or gateway pool while this update was being saved. Send the update again.`
            });
          }
        }

        // New credentials end the rotation that was issuing the old ones, before they are replaced.
        if (credentials && existingRotation) {
          await this.credentialRotationService.updateRotation({ connectionId, isAutoRotationEnabled: false }, tx);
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
            (platformCredentials) => saveConnection(platformCredentials)
          );
        } else {
          saved = await saveConnection(updatedCredentials);
        }

        if (updatedCredentials && usesGitHubApp(app, method)) {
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

    // A GitHub App connection leaves its installation and its GitHub App alone: other connections reuse both, and
    // they are managed on GitHub and under the GitHub Apps settings.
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

        // The stored ID, not the request's spelling of it: these two match the ID as text inside JSON.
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

  // A connection outside the caller's organization or the route's project reads exactly like a missing one, so
  // this runs before any permission or provider check.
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

  // In a project, an organization's GitHub App may be referenced only by actors who can also connect with the
  // organization's connections. Everyone else is limited to the project's own apps and the instance's shared app.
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

  // Validation only dials the target and reads back, so retrying it on another pool member is safe.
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

  // Some connections are bound to the external account they were created for, and new credentials must stay in it.
  private async assertSameExternalAccount(
    connection: AppConnection,
    updatedCredentials: TAppConnection["credentials"]
  ) {
    // Letting a Stripe reconnect point at a different account would strand every key a rotation already generated:
    // Stripe answers a delete for an unknown key with a 404, which rotation reads as already retired, so the keys
    // in the original account stay live with no way to revoke them through Infisical.
    if (connection.provider === AppConnectionProvider.Stripe) {
      const existingAccountId = ((await this.decryptCredentials(connection)) as { accountId?: string }).accountId;
      const updatedAccountId = (updatedCredentials as { accountId?: string }).accountId;

      if (existingAccountId && updatedAccountId !== existingAccountId) {
        throw new RuleViolationError({
          message: `This connection is bound to Stripe account ${existingAccountId}, but the app was authorized on account ${updatedAccountId}. Reconnect using the same account, or create a new connection for ${updatedAccountId}.`
        });
      }
    }

    // Rules store this workspace's team keys and statuses, so a key from another workspace would quietly stop matching.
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

  // Returns the callback that revokes the credential a newly created rotation replaced, to run after commit.
  private async applyRotationChange(
    change: {
      connectionId: string;
      hasNewCredentials: boolean;
      isAutoRotationEnabled?: boolean;
      rotation?: { rotationInterval?: number; rotateAtUtc?: TRotationSchedule };
      existingRotation: { rotationInterval: number; rotateAtUtc?: unknown } | null;
    },
    stores: TAppConnectionsStores,
    tx: TTransaction
  ): Promise<(() => Promise<void>) | undefined> {
    const { connectionId, hasNewCredentials, isAutoRotationEnabled, rotation, existingRotation } = change;
    const rotations = this.credentialRotationService;

    // New credentials tore the rotation down before the save, so it restarts on the requested or previous schedule.
    const restart = () =>
      rotations.updateRotation(
        {
          connectionId,
          isAutoRotationEnabled: true,
          rotationInterval: rotation?.rotationInterval ?? existingRotation!.rotationInterval,
          rotateAtUtc: rotation?.rotateAtUtc ?? (existingRotation!.rotateAtUtc as TRotationSchedule)
        },
        tx
      );

    if (isAutoRotationEnabled === undefined && !rotation) {
      if (hasNewCredentials && existingRotation) await restart();
      return undefined;
    }

    if (isAutoRotationEnabled === false) {
      // Keeps the schedule and stops running it. With new credentials the rotation is already stopped.
      if (!hasNewCredentials && existingRotation) {
        await rotations.updateRotation({ connectionId, isAutoRotationEnabled: false }, tx);
      }
      return undefined;
    }

    if (hasNewCredentials && existingRotation) {
      await restart();
      return undefined;
    }

    if (existingRotation && isAutoRotationEnabled === true) {
      await rotations.updateRotation({ connectionId, isAutoRotationEnabled: true, ...rotation }, tx);
      return undefined;
    }

    if (!existingRotation && isAutoRotationEnabled && rotation) {
      if (!rotation.rotationInterval || !rotation.rotateAtUtc) {
        throw new RuleViolationError({ message: "Rotation interval and schedule are required when enabling rotation" });
      }
      const created = await rotations.createRotation(
        { connectionId, rotationInterval: rotation.rotationInterval, rotateAtUtc: rotation.rotateAtUtc },
        tx
      );
      await stores.appConnectionStore.setAutoRotation(connectionId, true);
      return created.postCommitCallback;
    }

    if (existingRotation && rotation) {
      await rotations.updateRotation({ connectionId, ...rotation }, tx);
    }
    return undefined;
  }

  private decryptCredentials(connection: AppConnection) {
    return decryptAppConnectionCredentials({
      orgId: connection.orgId,
      projectId: connection.projectId,
      encryptedCredentials: connection.encryptedCredentials,
      kmsDataKeyService: this.kmsDataKeyService
    });
  }

  private async reveal(connection: AppConnection) {
    return this.providers.withFederatedCredential(
      await decryptAppConnection(connection.toJSON(), this.kmsDataKeyService)
    );
  }

  private async getProjectType(projectId: string) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    return project.type;
  }

  // eslint-disable-next-line class-methods-use-this
  private explainWriteFailure(error: unknown, name?: string) {
    if (isDatabaseError(error, DatabaseErrorCode.UniqueViolation)) {
      return new RuleViolationError({ message: `An App Connection with the name "${name}" already exists` });
    }
    // The only foreign key a write can break is the GitHub App link, when that app was deleted meanwhile.
    if (isDatabaseError(error, DatabaseErrorCode.ForeignKeyViolation)) {
      return new RuleViolationError({ message: "The selected GitHub App no longer exists. Please try again." });
    }
    return error;
  }
}
