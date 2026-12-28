import { Knex } from "knex";

import {
  AccessScope,
  ResourceType,
  TAgentVaultServiceCustomHeaders,
  TAgentVaultServices,
  TAgentVaultServiceSubstitutions,
  TAgentVaultServiceVariableReferencesInsert
} from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermission,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { PgSqlLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { hasPostgresConstraintViolation, hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { shake } from "@app/lib/fn";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";

import { findOnBehalfOfListScope, TOnBehalfOfDeps } from "../agent-vault-delegation/agent-vault-on-behalf-of-fns";
import { assertGitHubServiceDestination } from "../agent-vault-github/agent-vault-github-policy";
import type { TAgentVaultGitHubService } from "../agent-vault-github/agent-vault-github-service";
import {
  AGENT_VAULT_GRANTEE_ACTOR_TYPES,
  agentVaultGrantFnsFactory,
  agentVaultGrantScope,
  revokedActorIdsOf,
  TAgentVaultGrantTarget
} from "../agent-vault-grant/agent-vault-grant-fns";
import { TAgentVaultHookDALFactory } from "../agent-vault-hook/agent-vault-hook-dal";
import {
  assertAgentVaultHooksOnPlan,
  assertHookNarrowingFitsService,
  hookNotFoundByName,
  isServiceHookChange,
  NO_SERVICE_HOOK,
  pickHookNarrowing,
  serviceHookView,
  TAgentVaultServiceHookInput,
  TAgentVaultServiceHookView,
  toServiceHookColumns,
  TServiceHookColumns
} from "../agent-vault-hook/agent-vault-hook-fns";
import { TAgentVaultMemberDALFactory } from "../agent-vault-member/agent-vault-member-dal";
import {
  checkOauthClaimUnderLock,
  checkOauthServerUnderLock,
  OAUTH_SERVER_URL_NEEDS_AUTHORIZATION_MESSAGE,
  TAgentVaultOauthServiceFactory
} from "../agent-vault-oauth/agent-vault-oauth-service";
import {
  AGENT_VAULT_OAUTH_TOKEN_FIELDS,
  describeServiceOauthClientSecretProblem,
  describeServiceOauthImportProblem,
  describeServiceOauthSettingsProblem,
  nextServiceOauthSettings,
  isServiceOauthClientChanged,
  oauthServiceSignInFingerprintOf,
  sameServiceOauthSettings,
  sendsOauthSettings,
  sendsOauthTokens,
  serviceOauthSettingsOf,
  signInSettingsForService,
  toImportedServiceOauthCredential,
  toServiceOauthNotConnectedConfig
} from "../agent-vault-oauth/agent-vault-oauth-service-settings-fns";
import {
  hashAccessToken,
  isMemberProvidedOauth,
  isOwnServiceOauth,
  isServiceOauthNotConnected,
  isVariableOauth,
  memberOauthSetupOf,
  oauthConnectionStatusOf,
  oauthVariableIdOf
} from "../agent-vault-oauth/agent-vault-oauth-token-fns";
import {
  AGENT_VAULT_OAUTH_HEADER_NAME,
  AGENT_VAULT_OAUTH_HEADER_PREFIX,
  AgentVaultOauthClientAuthMethod,
  AgentVaultOauthRegistration,
  TAgentVaultOauthConfig,
  TAgentVaultOauthMemberConfig,
  TAgentVaultOauthSecret,
  TAgentVaultOauthServiceConfig,
  TAgentVaultOauthServiceNotConnectedConfig,
  TAgentVaultOauthServiceSettings,
  TAgentVaultOauthVariableCredentialConfig
} from "../agent-vault-oauth/agent-vault-oauth-types";
import { TAgentVaultPersonalValueDALFactory } from "../agent-vault-personal-value/agent-vault-personal-value-dal";
import {
  clearPersonalValuesAfterRevoke,
  sameMemberProvidedFields
} from "../agent-vault-personal-value/agent-vault-personal-value-fns";
import { TAgentVaultPersonalValueServiceFactory } from "../agent-vault-personal-value/agent-vault-personal-value-service";
import { toOauthVariableSettings } from "../agent-vault-variable/agent-vault-oauth-variable-fns";
import {
  TAgentVaultOauthVariableRow,
  TAgentVaultVariableDALFactory
} from "../agent-vault-variable/agent-vault-variable-dal";
import { TAgentVaultOauthVariableConfig } from "../agent-vault-variable/agent-vault-variable-types";
import { TAgentVaultActorNameDALs } from "../agent-vault/agent-vault-actor-name-fns";
import { describeConflict, findHostPatternConflicts } from "../agent-vault/agent-vault-conflict-fns";
import {
  AgentVaultGitHubCredentialSchema,
  TAgentVaultCredentialConfig
} from "../agent-vault/agent-vault-credential-schemas";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  TAgentVaultActorColumn,
  AgentVaultServiceType,
  AgentVaultSubstitutionSurface,
  AgentVaultVariableReferenceField,
  AgentVaultVariableType,
  TAgentVaultMemberProvidedField
} from "../agent-vault/agent-vault-enums";
import {
  describeNativeTlsCaChange,
  isNativeServiceType,
  toNativeTlsConfigInput
} from "../agent-vault/agent-vault-native-config-schemas";
import { ownerOrNullOf } from "../agent-vault/agent-vault-owner-fns";
import { heldReachOf, serviceIdsReachedThrough, TAgentVaultServiceReach } from "../agent-vault/agent-vault-permission";
import {
  findTooComplexAddedPattern,
  parseStoredResponseMasking
} from "../agent-vault/agent-vault-response-masking-schemas";
import {
  assertCredentialTypeSupported,
  assertServiceFieldsSupported,
  buildServiceConfig,
  dropReadBackServiceFields,
  getAgentVaultServiceType,
  getServiceServerUrl,
  isCredentialOfType,
  resolveServiceHostPattern,
  TAgentVaultServiceConfig,
  toServiceTypeFields
} from "../agent-vault/agent-vault-service-type-fns";
import {
  AGENT_VAULT_SSH_KEY_VARIABLE_MESSAGE,
  expandStoredVariableReferences,
  findStoredVariableIds,
  findVariableKeys,
  hasVariableReference,
  toStoredVariableReferences,
  toVariableReference
} from "../agent-vault/agent-vault-variable-fns";
import { TAgentVaultAccessBundleDALFactory, TAgentVaultAccessBundleListRow } from "./agent-vault-access-bundle-dal";
import {
  TAddMembersDTO,
  TAddBundleServicesDTO,
  TBundleServiceDTO,
  TAgentVaultBasicMemberField,
  TAgentVaultBearerMemberField,
  TAgentVaultCredentialSummary,
  TAgentVaultCredentialUpdate,
  TAgentVaultCustomHeaderUpdate,
  TAgentVaultServiceSummary,
  TAgentVaultVariableReferenceSummary,
  TCreateAccessBundleDTO,
  TCreateServiceDTO,
  TDeleteAccessBundleDTO,
  TDeleteServiceDTO,
  TGetAccessBundleDTO,
  TListAccessBundlesDTO,
  TListMcpToolsDTO,
  TListServicesDTO,
  TListMembersDTO,
  TRevokeMembersDTO,
  TServiceByIdDTO,
  TUpdateAccessBundleDTO,
  TUpdateServiceDTO
} from "./agent-vault-access-bundle-types";
import {
  assertNativeBasicHasUsername,
  assertRedisUserHasPassword,
  isStoredSecretReplaced,
  memberFieldsOf,
  memberOauthChangeOf,
  mergeCredential,
  needsStoredSecretFor,
  nextMemberFieldsOf,
  personalValuesToClearOf,
  splitCredential,
  storedHasCertificate,
  TCredentialWrite
} from "./agent-vault-credential-write-fns";
import { listMcpServerTools, McpListError } from "./agent-vault-mcp-tool-list-fns";
import { TAgentVaultServiceCustomHeaderDALFactory } from "./agent-vault-service-custom-header-dal";
import { TAgentVaultCatalogService, TAgentVaultServiceDALFactory } from "./agent-vault-service-dal";
import { TAgentVaultServiceSubstitutionDALFactory } from "./agent-vault-service-substitution-dal";
import {
  TAgentVaultServiceVariableReferenceDALFactory,
  TAgentVaultVariableReferenceWithKey
} from "./agent-vault-service-variable-reference-dal";
import {
  assertCustomHeadersDoNotShadowCredential,
  matchTransformationRows,
  planTransformationDiff,
  TTransformationWrite
} from "./agent-vault-transformation-fns";

type TAgentVaultAccessBundleServiceFactoryDep = {
  agentVaultGitHubService: Pick<
    TAgentVaultGitHubService,
    | "validateServiceCredential"
    | "describeInstallation"
    | "revokeForGrants"
    | "revokeForServiceChange"
    | "revokeForRemovedService"
    | "revokeSessionCredential"
  >;
  agentVaultAccessBundleDAL: TAgentVaultAccessBundleDALFactory;
  agentVaultServiceDAL: TAgentVaultServiceDALFactory;
  agentVaultServiceCustomHeaderDAL: TAgentVaultServiceCustomHeaderDALFactory;
  agentVaultServiceSubstitutionDAL: TAgentVaultServiceSubstitutionDALFactory;
  agentVaultVariableDAL: Pick<
    TAgentVaultVariableDALFactory,
    "findKeys" | "lockForReference" | "findValuesForResolve" | "findOauthForResolve"
  >;
  agentVaultServiceVariableReferenceDAL: TAgentVaultServiceVariableReferenceDALFactory;
  agentVaultPersonalValueDAL: Pick<
    TAgentVaultPersonalValueDALFactory,
    "delete" | "deleteForServiceExceptFields" | "deleteForActorsWithoutGrant"
  >;
  agentVaultPersonalValueService: Pick<TAgentVaultPersonalValueServiceFactory, "findStatusesForOwner">;
  accessBundlePermissionService: TAccessBundlePermissionService;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  kmsDataKeyService: TKmsDataKeyService;
  licenseService: Pick<TLicenseService, "getPlan">;
  agentVaultHookDAL: Pick<TAgentVaultHookDALFactory, "findByNameInProject" | "findByNameForService" | "findNamesByIds">;
  membershipDAL: Pick<
    TMembershipDALFactory,
    "findOne" | "find" | "insertMany" | "delete" | "deleteById" | "transaction" | "lockProjectMembershipsForActors"
  >;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany">;
  agentVaultMemberDAL: Pick<TAgentVaultMemberDALFactory, "findProductMembers">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find">;
  agentVaultDelegationDAL: TOnBehalfOfDeps["agentVaultDelegationDAL"];
  orgDAL: TOnBehalfOfDeps["orgDAL"];
  userDAL: TOnBehalfOfDeps["userDAL"];
  agentVaultOauthService: Pick<
    TAgentVaultOauthServiceFactory,
    | "claimAuthorization"
    | "buildCredentialFromAuthorization"
    | "readAuthorizationAccessToken"
    | "refreshServiceToken"
    | "refreshVariableToken"
    | "prepareMemberOauth"
  >;
} & TAgentVaultActorNameDALs;

export type TAgentVaultAccessBundleServiceFactory = ReturnType<typeof agentVaultAccessBundleServiceFactory>;

type TOauthVariablesById = ReadonlyMap<string, TAgentVaultOauthVariableRow>;

// The old shape capped the array at 100 entries; the cap moves here now that the body is three lists.
export const AGENT_VAULT_MAX_GRANTEES = 100;

// Every service and bundle, for a response that lists a service with all the bundles it is in.
const EVERY_SERVICE: TAgentVaultServiceReach = { accessBundleIds: null, grantedServiceIds: null };

export const agentVaultAccessBundleServiceFactory = (deps: TAgentVaultAccessBundleServiceFactoryDep) => {
  const {
    agentVaultAccessBundleDAL,
    agentVaultServiceDAL,
    agentVaultServiceCustomHeaderDAL,
    agentVaultServiceSubstitutionDAL,
    agentVaultVariableDAL,
    agentVaultServiceVariableReferenceDAL,
    agentVaultPersonalValueDAL,
    agentVaultPersonalValueService,
    accessBundlePermissionService,
    actorContextService,
    kmsDataKeyService,
    licenseService,
    agentVaultHookDAL,
    membershipDAL,
    agentVaultMemberDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    agentVaultOauthService,
    userDAL,
    agentVaultDelegationDAL,
    orgDAL
  } = deps;

  const bundleScope = (projectId: string, accessBundleId: string) =>
    agentVaultGrantScope(projectId, ResourceType.AgentVaultAccessBundle, accessBundleId);

  const lockServiceNames = (projectId: string, tx: Knex) =>
    tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.AgentVaultServiceNames(projectId)]);

  const bundleGrantTarget = (projectId: string, bundleId: string, requestedId: string): TAgentVaultGrantTarget => ({
    projectId,
    resourceType: ResourceType.AgentVaultAccessBundle,
    resourceId: bundleId,
    resourceNoun: "access bundle",
    lockResource: (tx) => agentVaultAccessBundleDAL.lockByIdInProject({ id: bundleId, projectId }, tx),
    notFoundMessage: `Access bundle with ID '${requestedId}' not found`
  });

  const { writeGrants, addGrants, revokeGrants } = agentVaultGrantFnsFactory(deps);

  const getProjectCipher = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const summarizeCredential = (
    service: TAgentVaultServices,
    oauthVariables: TOauthVariablesById = new Map()
  ): TAgentVaultCredentialSummary => {
    const config = service.credentialConfig as Record<string, string>;
    const memberProvidedFields = service.memberProvidedFields ?? [];
    switch (service.credentialType as AgentVaultCredentialType) {
      // Nothing secret and nothing that identifies the token. The member-provided summary includes the client ID, so the
      // UI can show which admin-entered client is kept.
      case AgentVaultCredentialType.GitHubApp:
        return AgentVaultGitHubCredentialSchema.parse(service.credentialConfig);
      case AgentVaultCredentialType.OAuth: {
        const variableId = oauthVariableIdOf(service);
        if (variableId) {
          // A variable the read can't find is one deleted since: its reference row holds it while the service uses it.
          const variable = oauthVariables.get(variableId);
          const connection = variable ? (variable.oauthConfig as TAgentVaultOauthVariableConfig).connection : null;
          return {
            type: AgentVaultCredentialType.OAuth,
            source: "variable",
            memberProvidedFields: [],
            ...(variable ? { variable: { id: variable.id, key: variable.key } } : {}),
            ...(connection
              ? oauthConnectionStatusOf(connection as TAgentVaultOauthConfig)
              : { status: AgentVaultOauthStatus.NotConnected, grantedScopes: [], requiredScopes: [] })
          };
        }
        if (isMemberProvidedOauth(service)) {
          const memberOauth = service.credentialConfig as TAgentVaultOauthMemberConfig;
          return {
            type: AgentVaultCredentialType.OAuth,
            source: "member",
            memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue],
            issuer: memberOauth.issuer,
            grantedScopes: [],
            requiredScopes: [],
            registration: memberOauth.registration,
            clientId: memberOauth.clientId,
            ...(memberOauth.settings ? { settings: memberOauth.settings } : {})
          };
        }
        if (isServiceOauthNotConnected(service)) {
          return {
            type: AgentVaultCredentialType.OAuth,
            source: "service",
            memberProvidedFields: [],
            status: AgentVaultOauthStatus.NotConnected,
            grantedScopes: [],
            requiredScopes: [],
            settings: (service.credentialConfig as TAgentVaultOauthServiceNotConnectedConfig).settings
          };
        }
        const ownOauth = service.credentialConfig as TAgentVaultOauthServiceConfig;
        return {
          type: AgentVaultCredentialType.OAuth,
          source: "service",
          memberProvidedFields: [],
          ...oauthConnectionStatusOf(ownOauth as TAgentVaultOauthConfig),
          settings: serviceOauthSettingsOf(ownOauth)
        };
      }
      case AgentVaultCredentialType.Bearer:
        return {
          type: AgentVaultCredentialType.Bearer,
          headerName: config.headerName,
          headerPrefix: config.headerPrefix,
          memberProvidedFields: memberProvidedFields as TAgentVaultBearerMemberField[]
        };
      case AgentVaultCredentialType.Basic:
        return {
          type: AgentVaultCredentialType.Basic,
          memberProvidedFields: memberProvidedFields as TAgentVaultBasicMemberField[]
        };
      case AgentVaultCredentialType.SshKey:
        return {
          type: AgentVaultCredentialType.SshKey,
          hasCertificate: Boolean((service.credentialConfig as { hasCertificate?: boolean }).hasCertificate)
        };
      default:
        return { type: AgentVaultCredentialType.Passthrough };
    }
  };

  const summarizeVariableReference = (
    reference: TAgentVaultVariableReferenceWithKey
  ): TAgentVaultVariableReferenceSummary => {
    const base = { variableId: reference.variableId, key: reference.key };
    // The field check constraint guarantees the id that matches the field is set.
    switch (reference.field as AgentVaultVariableReferenceField) {
      case AgentVaultVariableReferenceField.CustomHeader:
        return {
          ...base,
          field: AgentVaultVariableReferenceField.CustomHeader,
          customHeaderId: reference.customHeaderId!
        };
      case AgentVaultVariableReferenceField.Substitution:
        return {
          ...base,
          field: AgentVaultVariableReferenceField.Substitution,
          substitutionId: reference.substitutionId!
        };
      case AgentVaultVariableReferenceField.CredentialUsername:
        return { ...base, field: AgentVaultVariableReferenceField.CredentialUsername };
      default:
        return { ...base, field: AgentVaultVariableReferenceField.CredentialValue };
    }
  };

  // A type's create and update refuse the fields it can't use, so it never stores another kind of reference. This
  // only narrows the list to the kinds the type's response lists.
  const isReferenceOfField =
    <TField extends AgentVaultVariableReferenceField>(fields: readonly TField[]) =>
    (
      reference: TAgentVaultVariableReferenceSummary
    ): reference is Extract<TAgentVaultVariableReferenceSummary, { field: TField }> =>
      (fields as readonly AgentVaultVariableReferenceField[]).includes(reference.field);
  const isCredentialReference = isReferenceOfField([
    AgentVaultVariableReferenceField.CredentialValue,
    AgentVaultVariableReferenceField.CredentialUsername
  ]);

  // Built by hand rather than spread, so the sealed columns stay off the wire even if the response schema is
  // later loosened.
  const projectService = (
    service: TAgentVaultCatalogService,
    customHeaders: TAgentVaultServiceCustomHeaders[],
    substitutions: TAgentVaultServiceSubstitutions[],
    variableReferences: TAgentVaultVariableReferenceWithKey[],
    oauthVariables?: TOauthVariablesById
  ): TAgentVaultServiceSummary => {
    const base = {
      id: service.id,
      name: service.name,
      description: service.description ?? null,
      createdAt: service.createdAt,
      updatedAt: service.updatedAt
    };
    const references = variableReferences.map(summarizeVariableReference);
    const credential = summarizeCredential(service, oauthVariables);
    const customHeaderSummaries = customHeaders.map((header) => ({
      id: header.id,
      name: header.name,
      prefix: header.prefix
    }));
    // Every create and update checks the credential against the type, so this means a row written some other way.
    const unsupportedCredential = () =>
      new InternalServerError({
        message: `The service '${service.name}' has a credential its type doesn't support. Set its credential again.`
      });
    // Only the fields of the service's own type. A client that sends back what it read still gets through an
    // update, which drops the read-only fields it echoes.
    const typeFields = toServiceTypeFields(service);
    switch (typeFields.type) {
      case AgentVaultServiceType.Http:
        if (
          !isCredentialOfType(credential, [
            AgentVaultCredentialType.Bearer,
            AgentVaultCredentialType.Basic,
            AgentVaultCredentialType.Passthrough,
            AgentVaultCredentialType.OAuth,
            AgentVaultCredentialType.GitHubApp
          ])
        ) {
          throw unsupportedCredential();
        }
        return {
          ...base,
          ...typeFields,
          variableReferences: references,
          credential,
          customHeaders: customHeaderSummaries,
          substitutions: substitutions.map((substitution) => ({
            id: substitution.id,
            placeholder: substitution.placeholder,
            surfaces: substitution.surfaces as AgentVaultSubstitutionSurface[]
          }))
        };
      case AgentVaultServiceType.Mcp:
        if (!isCredentialOfType(credential, [AgentVaultCredentialType.Bearer, AgentVaultCredentialType.OAuth])) {
          throw unsupportedCredential();
        }
        return {
          ...base,
          ...typeFields,
          variableReferences: references.filter(
            isReferenceOfField([
              AgentVaultVariableReferenceField.CredentialValue,
              AgentVaultVariableReferenceField.CredentialUsername,
              AgentVaultVariableReferenceField.CustomHeader
            ])
          ),
          credential,
          customHeaders: customHeaderSummaries
        };
      case AgentVaultServiceType.Ssh:
        if (!isCredentialOfType(credential, [AgentVaultCredentialType.Basic, AgentVaultCredentialType.SshKey])) {
          throw unsupportedCredential();
        }
        return { ...base, ...typeFields, variableReferences: references.filter(isCredentialReference), credential };
      default:
        if (!isCredentialOfType(credential, [AgentVaultCredentialType.Basic])) throw unsupportedCredential();
        return { ...base, ...typeFields, variableReferences: references.filter(isCredentialReference), credential };
    }
  };

  const serviceVisibilityOf = (permission: ProjectPermission) => ({
    canReadVariables: permission.can({
      action: ProjectPermissionAgentVaultVariableActions.Read,
      subject: ProjectPermissionSub.AgentVaultVariables
    }),
    canSeeSetup: permission.can({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    }),
    canReadHooks: permission.can({
      action: ProjectPermissionAgentVaultHookActions.Read,
      subject: ProjectPermissionSub.AgentVaultHooks
    }),
    canSeeGrants: permission.can({
      action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    })
  });

  // A service as the caller may see it. Without Read on variables, variableReferences is left out: an empty list would
  // claim the service uses none. The OAuth sign-in state is the account of whoever set up the service, so only those who
  // can edit services get it. The hook is left out without Read on hooks, where null would claim there is none.
  const viewService = (
    service: TAgentVaultCatalogService,
    transformations: Awaited<ReturnType<typeof loadTransformations>>,
    {
      canReadVariables,
      canSeeSetup,
      canReadHooks,
      status
    }: {
      canReadVariables: boolean;
      canSeeSetup: boolean;
      canReadHooks: boolean;
      status?: Awaited<ReturnType<TAgentVaultPersonalValueServiceFactory["findStatusesForOwner"]>>[number];
    }
  ) => {
    const projected = projectService(
      service,
      transformations.customHeaders.filter((header) => header.serviceId === service.id),
      transformations.substitutions.filter((substitution) => substitution.serviceId === service.id),
      transformations.variableReferences.filter((reference) => reference.serviceId === service.id),
      transformations.oauthVariables
    );
    let { credential } = projected;
    // An OAuth variable's key is a variable read, like the keys in variableReferences.
    if (credential.type === AgentVaultCredentialType.OAuth && !canReadVariables) {
      credential = { ...credential, variable: undefined };
    }
    if (credential.type === AgentVaultCredentialType.OAuth && !canSeeSetup) {
      credential = {
        ...credential,
        expiresAt: undefined,
        authorizedAt: undefined,
        lastError: undefined,
        settings: undefined
      };
    }
    return {
      ...projected,
      credential,
      ...(canReadVariables ? {} : { variableReferences: undefined }),
      ...(canReadHooks ? { hook: serviceHookView(service, transformations.hookNames) } : {}),
      // The caller's own values, null when the admin sets the whole credential.
      personalValues: status ? { isConfigured: status.isConfigured, fields: status.fields } : null
    };
  };

  const loadOauthVariables = async (
    projectId: string,
    services: Pick<TAgentVaultServices, "credentialType" | "credentialConfig">[]
  ): Promise<TOauthVariablesById> => {
    const variableIds = [...new Set(services.map(oauthVariableIdOf).filter((id): id is string => Boolean(id)))];
    if (!variableIds.length) return new Map();
    const rows = await agentVaultVariableDAL.findOauthForResolve({ variableIds, projectId });
    return new Map(rows.map((row) => [row.id, row]));
  };

  const loadHookNames = (services: Pick<TAgentVaultServices, "projectId" | "hookId">[], tx?: Knex) => {
    const ids = services.flatMap((service) => (service.hookId ? [service.hookId] : []));
    return ids.length
      ? agentVaultHookDAL.findNamesByIds({ ids, projectId: services[0].projectId }, tx)
      : Promise.resolve(new Map<string, string>());
  };

  const loadTransformations = async (
    services: Pick<TAgentVaultServices, "id" | "projectId" | "credentialType" | "credentialConfig" | "hookId">[],
    tx?: Knex,
    { withVariableReferences = true }: { withVariableReferences?: boolean } = {}
  ) => {
    const serviceIds = services.map((service) => service.id);
    const [customHeaders, substitutions, variableReferences, oauthVariables, hookNames] = await Promise.all([
      agentVaultServiceCustomHeaderDAL.findByServiceIds(serviceIds, tx),
      agentVaultServiceSubstitutionDAL.findByServiceIds(serviceIds, tx),
      withVariableReferences ? agentVaultServiceVariableReferenceDAL.findByServiceIds(serviceIds, tx) : [],
      services.length ? loadOauthVariables(services[0].projectId, services) : new Map(),
      loadHookNames(services, tx)
    ]);
    return { customHeaders, substitutions, variableReferences, oauthVariables, hookNames };
  };

  // What a missing key's error calls the field. Never the value itself, which is secret.
  type TReferencingText = { label: string; text: string };

  type TReferenceTarget = {
    field: AgentVaultVariableReferenceField;
    customHeaderId?: string;
    substitutionId?: string;
  };

  const credentialReferenceTexts = (credential: TAgentVaultCredentialUpdate): TReferencingText[] => {
    switch (credential.type) {
      case AgentVaultCredentialType.Bearer:
        return credential.value === undefined ? [] : [{ label: "The token", text: credential.value }];
      case AgentVaultCredentialType.Basic:
        return [
          ...(credential.username === undefined ? [] : [{ label: "The username", text: credential.username }]),
          ...(credential.password === undefined ? [] : [{ label: "The password", text: credential.password }])
        ];
      // A key spans lines, which a variable's value can't, so none of the three parts takes a reference yet.
      case AgentVaultCredentialType.SshKey:
        if (
          [credential.username, credential.privateKey, credential.certificate].some(
            (text) => text && hasVariableReference(text)
          )
        ) {
          throw new BadRequestError({ message: AGENT_VAULT_SSH_KEY_VARIABLE_MESSAGE });
        }
        return [];
      default:
        return [];
    }
  };

  // A key Agent Vault does not define would reach the host as literal braces, so it fails the save instead.
  // Stored text that a save keeps rather than writes needs the lookup only for the ids it holds.
  // Typed text that names a global sends that global's value to a host the caller chose, so it takes ReadValue on
  // variables, checked before the lookup so a missing key can't be told from one the caller may not read.
  const loadProjectVariables = async (
    { projectId, permission }: { projectId: string; permission: ProjectPermission },
    texts: TReferencingText[],
    storedTexts: string[] = []
  ) => {
    const typesReferences = texts.some(({ text }) => findVariableKeys(text).length);
    if (!typesReferences && !storedTexts.some((text) => findStoredVariableIds(text).length)) {
      return { idOfKey: new Map<string, string>(), variableIds: new Set<string>() };
    }
    if (typesReferences) {
      permission.assert({
        action: ProjectPermissionAgentVaultVariableActions.ReadValue,
        subject: ProjectPermissionSub.AgentVaultVariables
      });
    }

    const variables = await agentVaultVariableDAL.findKeys({ projectId, owner: null });
    const idOfKey = new Map(variables.map((variable) => [variable.key, variable.id]));

    // Resolve never puts an OAuth variable's tokens into text, so a reference to one would reach the host as braces.
    const oauthKeys = new Set(
      variables.filter((variable) => variable.type === AgentVaultVariableType.OAuth).map((variable) => variable.key)
    );
    texts.forEach(({ label, text }) => {
      const keys = findVariableKeys(text);
      const missing = keys.find((key) => !idOfKey.has(key));
      if (missing) {
        throw new BadRequestError({
          message: `${label} uses ${toVariableReference(missing)}, but there's no global variable named '${missing}'. Correct the name, or enter the value itself.`
        });
      }
      const oauthKey = keys.find((key) => oauthKeys.has(key));
      if (oauthKey) {
        throw new BadRequestError({
          message: `${label} uses ${toVariableReference(oauthKey)}, but '${oauthKey}' is an OAuth variable, which can't be used in text. Set the service's credential to OAuth and choose the variable there.`
        });
      }
    });

    return { idOfKey, variableIds: new Set(variables.map((variable) => variable.id)) };
  };

  // Only text that arrived with the request is stored. A basic credential's kept half is already stored text,
  // and one saved before variables existed has to keep reaching the host exactly as it was.
  const storeCredentialReferences = (
    credential: TAgentVaultCredentialUpdate,
    store: (text: string) => string
  ): TAgentVaultCredentialUpdate => {
    switch (credential.type) {
      case AgentVaultCredentialType.Bearer:
        return credential.value === undefined ? credential : { ...credential, value: store(credential.value) };
      case AgentVaultCredentialType.Basic:
        return {
          ...credential,
          ...(credential.username === undefined ? {} : { username: store(credential.username) }),
          ...(credential.password === undefined ? {} : { password: store(credential.password) })
        };
      default:
        return credential;
    }
  };

  // Read off the stored text the way resolve reads it, never off the request. Nothing in the database can check
  // the rows against sealed text, and an id resolve expands without a row is a variable the delete refusal lets
  // go while a service still uses it.
  const referenceRowsOf = (
    serviceId: string,
    target: TReferenceTarget,
    storedText: string,
    variableIds: ReadonlySet<string>
  ): TAgentVaultServiceVariableReferencesInsert[] =>
    findStoredVariableIds(storedText)
      // Resolve leaves an id that names no variable of this project as text, so it gets no row either.
      .filter((variableId) => variableIds.has(variableId))
      .map((variableId) => ({
        serviceId,
        variableId,
        field: target.field,
        customHeaderId: target.customHeaderId ?? null,
        substitutionId: target.substitutionId ?? null
      }));

  const credentialReferenceRowsOf = (
    serviceId: string,
    storedSecret: TCredentialWrite["secret"],
    variableIds: ReadonlySet<string>
  ) =>
    Object.entries(storedSecret ?? {})
      // An SSH key's parts never store a reference.
      .filter(([part]) => part === "username" || part === "password" || part === "value")
      .flatMap(([part, text]) =>
        referenceRowsOf(
          serviceId,
          {
            field:
              part === "username"
                ? AgentVaultVariableReferenceField.CredentialUsername
                : AgentVaultVariableReferenceField.CredentialValue
          },
          text,
          variableIds
        )
      );

  // The reference is stored by id, so a variable deleted after the key lookup is caught when the save locks the
  // rows it references (insertReferenceRows). The deferred foreign key is only the backstop.
  const VARIABLE_DELETED_DURING_SAVE_MESSAGE =
    "A variable this service uses was deleted while it was being saved. Check its variable references and save again.";

  // Every other foreign key a save can trip names a row the save wrote itself or, on update, the service, which
  // a delete removes without taking the bundle lock. So only this one means a variable went away.
  const VARIABLE_REFERENCE_VARIABLE_FOREIGN_KEY = "agent_vault_service_variable_references_variableid_foreign";

  // A variable is deleted under its own row lock, not a bundle's, so a save holds the rows it references until it
  // commits. A delete then waits for the save and sees its references, and an id already gone fails the save here.
  const insertReferenceRows = async (
    projectId: string,
    rows: TAgentVaultServiceVariableReferencesInsert[],
    tx: Knex
  ) => {
    if (!rows.length) return;
    const variableIds = [...new Set(rows.map((row) => row.variableId))];
    const present = await agentVaultVariableDAL.lockForReference({ projectId, owner: null, variableIds }, tx);
    if (present.length !== variableIds.length) {
      throw new BadRequestError({ message: VARIABLE_DELETED_DURING_SAVE_MESSAGE });
    }
    await agentVaultServiceVariableReferenceDAL.insertMany(rows, tx);
  };

  const MEMBER_OAUTH_SECRET_MOVED_MESSAGE =
    "The sign-in now goes to a different OAuth issuer or token endpoint, so the stored client secret won't be sent there. Enter the client secret again, or the client ID and secret of an OAuth app registered with the new provider.";
  const CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE =
    "This service's credential was changed by another save while this one was in progress. Reload the service and save again.";

  // An authorization only comes from a browser sign-in in the UI, so a machine identity could never hold one.
  const assertOauthConnectedByUser = (ctx: TGetAccessBundleDTO["ctx"], credential?: TAgentVaultCredentialUpdate) => {
    if (
      credential?.type === AgentVaultCredentialType.OAuth &&
      credential.authorizationId &&
      ctx.principal.type !== ActorType.USER
    ) {
      throw new BadRequestError({
        message:
          "An 'authorizationId' comes from a sign-in a user finished in the Infisical UI. To sign a service in through the API, save its OAuth settings, then start a sign-in for the service.",
        details: { field: "credential.authorizationId" }
      });
    }
  };

  // Naming an OAuth variable sends its tokens to the service's host, as a typed {{KEY}} sends a value, so it takes
  // ReadValue on variables too, checked before the lookup so a missing key can't be told from one the caller may not
  // read. Read on the primary, since a variable created a moment earlier may not be on a replica yet.
  const findOauthVariableForCredential = async (
    { projectId, permission }: { projectId: string; permission: ProjectPermission },
    key: string
  ) => {
    permission.assert({
      action: ProjectPermissionAgentVaultVariableActions.ReadValue,
      subject: ProjectPermissionSub.AgentVaultVariables
    });
    const variable = (await agentVaultVariableDAL.findKeys({ projectId, owner: null })).find((row) => row.key === key);
    if (!variable) {
      throw new BadRequestError({
        message: `There's no global variable named '${key}'. Create it as an OAuth variable first, or correct the name.`,
        details: { field: "credential.variable" }
      });
    }
    if (variable.type !== AgentVaultVariableType.OAuth) {
      throw new BadRequestError({
        message: `'${key}' is a text variable, and an OAuth credential takes an OAuth variable. To send a text variable, use a bearer or basic credential with ${toVariableReference(key)}.`,
        details: { field: "credential.variable" }
      });
    }
    return { id: variable.id, key: variable.key };
  };

  const oauthVariableCredentialConfigOf = (variableId: string): TAgentVaultOauthVariableCredentialConfig => ({
    type: AgentVaultCredentialType.OAuth,
    source: "variable",
    variableId
  });

  // The row that holds an OAuth variable in place while a service sends it, the way a typed reference's row does.
  const oauthVariableReferenceRow = (
    serviceId: string,
    variableId: string
  ): TAgentVaultServiceVariableReferencesInsert => ({
    serviceId,
    variableId,
    field: AgentVaultVariableReferenceField.CredentialValue,
    customHeaderId: null,
    substitutionId: null
  });

  // The tokens come from an authorization the same user completed. Claiming it deletes it right before the write,
  // and a save that then fails puts it back, so it can be retried without authorizing again.
  const claimOauthCredential = async ({
    projectId,
    ctx,
    serviceId,
    serverUrl,
    authorizationId,
    previousRequiredScopes
  }: {
    projectId: string;
    ctx: TGetAccessBundleDTO["ctx"];
    serviceId?: string;
    serverUrl: string | null;
    authorizationId: string;
    previousRequiredScopes?: string[];
  }) => {
    const claim = await agentVaultOauthService.claimAuthorization({
      authorizationId,
      projectId,
      serviceId,
      ctx,
      serverUrl
    });
    const build = (requiredScopes?: string[]) =>
      agentVaultOauthService.buildCredentialFromAuthorization(claim.record, { previousRequiredScopes: requiredScopes });
    try {
      return { claim, ...build(previousRequiredScopes), rebuild: build };
    } catch (err) {
      await claim.restore();
      throw err;
    }
  };

  const oauthFieldError = ({ field, message }: { field: string; message: string }) =>
    new BadRequestError({ message, details: { field: `credential.${field}` } });

  /**
   * The provider settings each member signs in with, for a save that leaves the sign-in to members: what it sent over
   * what is stored. An HTTP service always has them, carried over from its own sign-in when it had one. An MCP service
   * has none until a save sends some, and until then its members discover from its server URL.
   */
  const memberOauthSettingsOf = ({
    credential,
    target,
    stored
  }: {
    credential?: Extract<TAgentVaultCredentialUpdate, { type: AgentVaultCredentialType.OAuth }>;
    target: { type: AgentVaultServiceType; config: unknown };
    stored?: TAgentVaultServices;
  }): TAgentVaultOauthServiceSettings | undefined => {
    if (credential && sendsOauthTokens(credential)) {
      const field = AGENT_VAULT_OAUTH_TOKEN_FIELDS.find((candidate) => credential[candidate] !== undefined)!;
      throw oauthFieldError({
        field,
        message: `Leave '${field}' out: each member signs in with their own account. To import tokens for the service itself, also send memberProvidedFields as an empty list.`
      });
    }
    if (credential?.redirectUri) {
      throw oauthFieldError({
        field: "redirectUri",
        message:
          "Leave 'redirectUri' out: members sign in from the Infisical dashboard, which always finishes on Infisical's own callback page."
      });
    }
    const storedMember =
      stored && isMemberProvidedOauth(stored) ? (stored.credentialConfig as TAgentVaultOauthMemberConfig) : undefined;
    let storedSettings = storedMember?.settings ?? null;
    if (!storedSettings && target.type === AgentVaultServiceType.Http && stored && isOwnServiceOauth(stored)) {
      storedSettings = serviceOauthSettingsOf(
        stored.credentialConfig as TAgentVaultOauthServiceConfig | TAgentVaultOauthServiceNotConnectedConfig
      );
    }
    if (
      target.type === AgentVaultServiceType.Mcp &&
      !storedSettings &&
      !(credential && sendsOauthSettings(credential))
    ) {
      return undefined;
    }
    // An MCP service saved before settings were kept has only its client, which the first edit of them keeps.
    if (!storedSettings && storedMember?.registration === AgentVaultOauthRegistration.Manual) {
      storedSettings = toOauthVariableSettings({ clientId: storedMember.clientId ?? undefined });
    }
    if (credential?.registration) {
      throw oauthFieldError({
        field: "registration",
        message:
          "Leave 'registration' out. To register a client at each member's sign-in, leave out 'clientId', or send it as null."
      });
    }
    // A member's sign-in always finishes on Infisical's callback page, so a redirect URI kept from the service's own
    // sign-in has nothing to do.
    const settings = {
      ...(credential ? nextServiceOauthSettings(credential, storedSettings) : storedSettings!),
      redirectUri: null
    };
    const problem = describeServiceOauthSettingsProblem(settings, target);
    if (problem) throw oauthFieldError(problem);
    const secretProblem = describeServiceOauthClientSecretProblem(settings, credential?.clientSecret, {
      required: false
    });
    if (secretProblem) throw oauthFieldError(secretProblem);
    return settings;
  };

  /**
   * A service's own sign-in as a save leaves it, when the save sends no authorization: tokens it imports, settings to
   * sign in with later, or the stored tokens kept under new scopes, client name or redirect URI. Settings that change
   * the provider, client or MCP server disconnect it, since its tokens belong to the old one. A client secret is kept
   * while the client and the token endpoint it is sent to stay the same. Opens the stored blob only to keep its secret,
   * so call it before the lock.
   */
  const prepareOwnOauth = async ({
    credential,
    target,
    stored,
    projectId
  }: {
    credential: Extract<TAgentVaultCredentialUpdate, { type: AgentVaultCredentialType.OAuth }>;
    // The service's type and config after the save.
    target: { type: AgentVaultServiceType; config: unknown };
    stored?: TAgentVaultServices;
    projectId: string;
  }) => {
    if (credential.registration) {
      throw oauthFieldError({
        field: "registration",
        message:
          "Leave 'registration' out. To register a client at each sign-in, leave out 'clientId', or send it as null."
      });
    }
    const storedOwn = stored && isOwnServiceOauth(stored) ? stored : undefined;
    const storedConfig = storedOwn?.credentialConfig as
      | TAgentVaultOauthServiceConfig
      | TAgentVaultOauthServiceNotConnectedConfig
      | undefined;
    const storedSettings = storedConfig ? serviceOauthSettingsOf(storedConfig) : null;
    const settings = nextServiceOauthSettings(credential, storedSettings);
    const settingsProblem = describeServiceOauthSettingsProblem(settings, target);
    if (settingsProblem) throw oauthFieldError(settingsProblem);

    const sealedOf = (secret: Record<string, string | undefined>) =>
      getProjectCipher(projectId).then(
        ({ encryptor }) => encryptor({ plainText: Buffer.from(JSON.stringify(secret)) }).cipherTextBlob
      );
    const openStored = async <T>() => {
      const { decryptor } = await getProjectCipher(projectId);
      return JSON.parse(decryptor({ cipherTextBlob: storedOwn!.encryptedCredential! }).toString("utf-8")) as T;
    };

    if (sendsOauthTokens(credential)) {
      const importProblem = describeServiceOauthImportProblem(
        signInSettingsForService(settings, target),
        credential.clientSecret
      );
      if (importProblem) throw oauthFieldError(importProblem);
      const { config, secret } = toImportedServiceOauthCredential(
        settings,
        {
          accessToken: credential.accessToken!,
          refreshToken: credential.refreshToken,
          expiresAt: credential.expiresAt,
          clientSecret: credential.clientSecret
        },
        target,
        new Date()
      );
      return {
        config,
        encryptedCredential: await sealedOf(secret),
        keepsTokens: false,
        reusesStoredSecret: false,
        imported: true,
        settings
      };
    }

    const secretProblem = describeServiceOauthClientSecretProblem(settings, credential.clientSecret, {
      required: false
    });
    if (secretProblem) throw oauthFieldError(secretProblem);

    const connected = Boolean(storedOwn && !isServiceOauthNotConnected(storedOwn));
    const signInChanged =
      !storedSettings ||
      oauthServiceSignInFingerprintOf(storedSettings, stored!) !== oauthServiceSignInFingerprintOf(settings, target);
    const keepsClient =
      Boolean(storedSettings) &&
      !isServiceOauthClientChanged({ settings: storedSettings!, service: stored! }, { settings, service: target });

    if (!connected || signInChanged) {
      const clientSecret =
        credential.clientSecret ??
        (keepsClient && settings.clientId && storedOwn?.encryptedCredential
          ? (await openStored<{ clientSecret?: string }>()).clientSecret
          : undefined);
      return {
        config: toServiceOauthNotConnectedConfig(settings) as TAgentVaultCredentialConfig,
        encryptedCredential: clientSecret ? await sealedOf({ clientSecret }) : null,
        keepsTokens: false,
        reusesStoredSecret: !credential.clientSecret && Boolean(clientSecret),
        imported: false,
        settings
      };
    }

    // Connected, and signing in with the same provider, client and server: the tokens stay. A new client secret is
    // sealed with them, for the next refresh.
    return {
      config: { ...storedConfig!, settings } as TAgentVaultCredentialConfig,
      encryptedCredential: credential.clientSecret
        ? await sealedOf({ ...(await openStored<TAgentVaultOauthSecret>()), clientSecret: credential.clientSecret })
        : undefined,
      keepsTokens: true,
      reusesStoredSecret: false,
      imported: false,
      settings
    };
  };

  // A bundle the caller cannot reach is a 404, never a 403, which would confirm the id exists.
  const resolveReachableBundle = async ({ projectId, ctx, accessBundleId }: TGetAccessBundleDTO) => {
    const reachability = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });

    const bundle = await agentVaultAccessBundleDAL.findByIdInProject({ id: accessBundleId, projectId });
    // Postgres compares uuids case-insensitively but this list does not, so an uppercase id would miss.
    const unreachable =
      reachability.accessBundleIds && !reachability.accessBundleIds.includes(accessBundleId.toLowerCase());
    if (!bundle || unreachable) {
      throw new NotFoundError({ message: `Access bundle with ID '${accessBundleId}' not found` });
    }

    return { bundle, ...reachability };
  };

  // What a session on the user's behalf could use, counted against the user's personal values.
  const $onBehalfOfListScope = async (scope: Parameters<typeof findOnBehalfOfListScope>[1]) => ({
    ...(await findOnBehalfOfListScope(
      { agentVaultDelegationDAL, userDAL, orgDAL, accessBundlePermissionService, actorContextService },
      scope
    )),
    excludeIds: [] as string[]
  });

  // Setup is counted over every bundle the caller reaches, since an admin can start a session on one they were never
  // granted.
  const listAccessBundles = async ({
    projectId,
    ctx,
    requiresSetup,
    granted,
    onBehalfOf,
    ...page
  }: TListAccessBundlesDTO) => {
    const reachability = await accessBundlePermissionService.getGrantedAccessBundlePermission({
      actor: ctx,
      projectId
    });
    const { permission, accessBundleIds, grantedAccessBundleIds } = reachability;
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Read,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    const { scopeIds, excludeIds, owner } = onBehalfOf
      ? await $onBehalfOfListScope({ projectId, ctx, onBehalfOf, callerReach: reachability }).then((scope) => ({
          ...scope,
          scopeIds: scope.reach.accessBundleIds
        }))
      : {
          // null is every bundle in the project, which only an admin reaches.
          scopeIds: granted ? grantedAccessBundleIds : accessBundleIds,
          excludeIds: granted === false ? grantedAccessBundleIds : [],
          owner: ownerOrNullOf(ctx)
        };
    const excluded = new Set(excludeIds);
    const pendingByBundleOf = async (bundleIds: string[] | null) => {
      const byBundle = new Map<string, { id: string; name: string }[]>();
      if (!owner || bundleIds?.length === 0) return byBundle;
      const statuses = await agentVaultPersonalValueService.findStatusesForOwner({
        projectId,
        owner,
        accessBundleIds: bundleIds,
        withVariableReferences: false
      });
      statuses.forEach((status) => {
        const bundleId = status.accessBundleId;
        if (status.isConfigured || !bundleId || excluded.has(bundleId)) return;
        byBundle.set(bundleId, [...(byBundle.get(bundleId) ?? []), { id: status.serviceId, name: status.serviceName }]);
      });
      return byBundle;
    };
    const withSetup = (
      accessBundles: TAgentVaultAccessBundleListRow[],
      pendingByBundle: Map<string, { id: string; name: string }[]>
    ) =>
      accessBundles.map((bundle) => ({
        ...bundle,
        servicesRequiringSetup: pendingByBundle.get(bundle.id) ?? []
      }));

    // Either setup filter needs every bundle's status before it can page; the plain list only needs the page's.
    if (requiresSetup !== undefined) {
      const pendingByBundle = await pendingByBundleOf(scopeIds);
      const pendingIds = [...pendingByBundle.keys()];
      const { accessBundles, totalCount } = await agentVaultAccessBundleDAL.findForList({
        projectId,
        ...(requiresSetup
          ? { accessBundleIds: pendingIds }
          : { accessBundleIds: scopeIds, excludeAccessBundleIds: [...excludeIds, ...pendingIds] }),
        ...page
      });
      return { accessBundles: withSetup(accessBundles, pendingByBundle), totalCount };
    }

    const { accessBundles, totalCount } = await agentVaultAccessBundleDAL.findForList({
      projectId,
      accessBundleIds: scopeIds,
      excludeAccessBundleIds: excludeIds,
      ...page
    });
    const pendingByBundle = await pendingByBundleOf(accessBundles.map((bundle) => bundle.id));
    return { accessBundles: withSetup(accessBundles, pendingByBundle), totalCount };
  };

  // Each service carries the same accessBundles and accessCounts as the services list, so a bundle's services read the
  // way they do there.
  const getAccessBundleById = async (dto: TGetAccessBundleDTO) => {
    const { bundle, permission, accessBundleIds } = await resolveReachableBundle(dto);
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Read,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
    const { canReadVariables, canSeeSetup, canReadHooks, canSeeGrants } = serviceVisibilityOf(permission);

    const services = await agentVaultServiceDAL.findByAccessBundleId(bundle.id);
    const serviceIds = services.map((service) => service.id);
    const owner = ownerOrNullOf(dto.ctx);
    const [transformations, statuses, bundlesByService, grantsByService, accessByService] = await Promise.all([
      loadTransformations(services, undefined, { withVariableReferences: canReadVariables }),
      owner
        ? agentVaultPersonalValueService.findStatusesForOwner({
            projectId: dto.projectId,
            owner,
            accessBundleIds: [bundle.id]
          })
        : [],
      agentVaultServiceDAL.findBundlesForServices(serviceIds, accessBundleIds),
      canSeeGrants ? agentVaultServiceDAL.countGrantsForServices(dto.projectId, serviceIds) : undefined,
      canSeeGrants ? agentVaultServiceDAL.countAccessForServices(dto.projectId, serviceIds) : undefined
    ]);

    return {
      id: bundle.id,
      projectId: bundle.projectId,
      name: bundle.name,
      description: bundle.description ?? null,
      createdAt: bundle.createdAt,
      updatedAt: bundle.updatedAt,
      services: services.map((service) => ({
        // The bundle being read. Python SDK v1.4.0 and older fail to parse a service without it.
        accessBundleId: bundle.id,
        ...viewService(service, transformations, {
          canReadVariables,
          canSeeSetup,
          canReadHooks,
          status: statuses.find((entry) => entry.serviceId === service.id)
        }),
        accessBundles: bundlesByService.get(service.id) ?? [],
        ...(grantsByService && {
          directGrantCounts: grantsByService.get(service.id) ?? { users: 0, groups: 0, machineIdentities: 0 }
        }),
        ...(accessByService && {
          accessCounts: accessByService.get(service.id) ?? { users: 0, groups: 0, machineIdentities: 0 }
        })
      }))
    };
  };

  const createAccessBundle = async ({ projectId, ctx, name, description }: TCreateAccessBundleDTO) => {
    const { permission } = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Create,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    const existing = await agentVaultAccessBundleDAL.findOne({ projectId, name });
    if (existing) {
      throw new BadRequestError({ message: `An access bundle named '${name}' already exists` });
    }

    let creatorColumn: TAgentVaultActorColumn | null = null;
    if (ctx.principal.type === ActorType.USER) creatorColumn = "actorUserId";
    else if (ctx.principal.type === ActorType.IDENTITY) creatorColumn = "actorIdentityId";

    const create = () =>
      agentVaultAccessBundleDAL.transaction(async (tx) => {
        const bundle = await agentVaultAccessBundleDAL.create({ projectId, name, description }, tx);

        if (creatorColumn) {
          const direct = await membershipDAL.findOne(
            { scope: AccessScope.Project, scopeProjectId: projectId, [creatorColumn]: ctx.principal.id },
            tx
          );
          if (direct) {
            await writeGrants(
              {
                projectId,
                orgId: ctx.org.id,
                resourceType: ResourceType.AgentVaultAccessBundle,
                resourceId: bundle.id,
                actors: [{ actorColumn: creatorColumn, actorId: ctx.principal.id }]
              },
              tx
            );
          }
        }

        return bundle;
      });

    try {
      return await create();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({ message: `An access bundle named '${name}' already exists` });
      }
      throw err;
    }
  };

  const updateAccessBundle = async ({ accessBundleId, name, description, ...rest }: TUpdateAccessBundleDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    if (name && name !== bundle.name) {
      const existing = await agentVaultAccessBundleDAL.findOne({ projectId: rest.projectId, name });
      if (existing) throw new BadRequestError({ message: `An access bundle named '${name}' already exists` });
    }

    try {
      return await agentVaultAccessBundleDAL.updateById(bundle.id, { name, description });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({ message: `An access bundle named '${name}' already exists` });
      }
      throw err;
    }
  };

  const deleteAccessBundle = async ({ accessBundleId, ...rest }: TDeleteAccessBundleDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Delete,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    // Locks in the order every path takes them, bundle row, services, grants, values, so this can't deadlock with
    // a grant, a personal values save or a removal. The services stay in the project; the delete only takes their links,
    // and roles go with the grants. Whoever the bundle gave a service to keeps what they saved for it only while
    // another bundle still gives it to them.
    const { deleted, revoked } = await agentVaultAccessBundleDAL.transaction(async (tx) => {
      await lockServiceNames(rest.projectId, tx);
      await agentVaultAccessBundleDAL.lockByIdInProject({ id: bundle.id, projectId: rest.projectId }, tx);
      const services = await agentVaultServiceDAL.lockByAccessBundleId(bundle.id, tx);
      const grants = await membershipDAL.delete(bundleScope(rest.projectId, bundle.id), tx);
      const revokedSessions = grants.length
        ? await deps.agentVaultGitHubService.revokeForGrants(
            grants.map(({ id }) => id),
            tx
          )
        : [];
      const deletedBundle = await agentVaultAccessBundleDAL.deleteById(bundle.id, tx);
      await clearPersonalValuesAfterRevoke(
        { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
        {
          projectId: rest.projectId,
          serviceIds: services.map((service) => service.id),
          userIds: grants.flatMap((row) => (row.actorUserId ? [row.actorUserId] : [])),
          identityIds: grants.flatMap((row) => (row.actorIdentityId ? [row.actorIdentityId] : [])),
          groupIds: grants.flatMap((row) => (row.actorGroupId ? [row.actorGroupId] : []))
        },
        tx
      );
      return { deleted: deletedBundle, revoked: revokedSessions };
    });
    await Promise.all(revoked.map((id) => deps.agentVaultGitHubService.revokeSessionCredential(id)));
    return deleted;
  };

  // A bundle can't hold two services covering the same host, so a service is checked against every bundle it is or
  // will be in.
  const checkHostPatternConflicts = async (
    {
      accessBundles,
      hostPattern,
      excludeServiceId,
      addingName
    }: {
      accessBundles: { id: string; name: string }[];
      hostPattern: string | null;
      excludeServiceId?: string;
      // Names the service being added, for a request that adds several.
      addingName?: string;
    },
    // Without a tx this reads the replica outside any lock, so two creates for the same host both pass.
    tx?: Knex
  ) => {
    if (!hostPattern) return;
    for (const bundle of accessBundles) {
      // eslint-disable-next-line no-await-in-loop
      const siblings = await agentVaultServiceDAL.findByAccessBundleId(bundle.id, tx);
      const conflicts = findHostPatternConflicts(
        hostPattern,
        siblings.filter((candidate) => candidate.id !== excludeServiceId)
      );
      if (conflicts.length) {
        const message = describeConflict(conflicts[0], bundle.name);
        throw new BadRequestError({ message: addingName ? `Can't add '${addingName}': ${message}` : message });
      }
    }
  };

  // `details.field` names the input at fault, so the service sheet can show it on the Name field.
  const serviceNameTaken = (name: string) =>
    new BadRequestError({
      message: `A service named '${name}' already exists in this project. Choose another name.`,
      details: { field: "name" }
    });

  // The bundles a request names, all in the project, each once, in the order given.
  const findBundlesInProject = async (projectId: string, accessBundleIds: string[], tx?: Knex) => {
    const bundles: { id: string; name: string }[] = [];
    for (const id of [...new Set(accessBundleIds.map((bundleId) => bundleId.toLowerCase()))]) {
      // eslint-disable-next-line no-await-in-loop
      const bundle = await agentVaultAccessBundleDAL.findByIdInProject({ id, projectId }, tx);
      if (!bundle) throw new NotFoundError({ message: `Access bundle with ID '${id}' not found` });
      bundles.push({ id: bundle.id, name: bundle.name });
    }
    return bundles;
  };

  const requireServiceWrite = async (dto: { projectId: string; ctx: TGetAccessBundleDTO["ctx"] }) => {
    const { permission } = await accessBundlePermissionService.getAccessBundlePermission({
      actor: dto.ctx,
      projectId: dto.projectId
    });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
    return permission;
  };

  // Setting a hook on a service is like using a variable in it: Edit on services, plus Read on hooks to name one. The
  // plan gates only setting or changing one; removing it is never gated. The narrowing must fit the service's type.
  const $checkServiceHook = async (
    hook: TAgentVaultServiceHookInput,
    {
      permission,
      projectId,
      orgId,
      service,
      current
    }: {
      permission: ProjectPermission;
      projectId: string;
      orgId: string;
      service: { name: string; type: AgentVaultServiceType };
      current?: Pick<TAgentVaultServices, "hookId" | "hookMethods" | "hookPaths" | "hookTools">;
    }
  ) => {
    permission.assert({
      action: ProjectPermissionAgentVaultHookActions.Read,
      subject: ProjectPermissionSub.AgentVaultHooks
    });
    assertHookNarrowingFitsService(hook, service);
    const found = await agentVaultHookDAL.findByNameInProject({ name: hook.name, projectId });
    if (!found) throw hookNotFoundByName(hook.name);
    if (!current || isServiceHookChange({ id: found.id, ...hook }, current)) {
      await assertAgentVaultHooksOnPlan(licenseService, orgId);
    }
  };

  // In the service write's transaction, after its service locks, so a hook deleted meanwhile is a 404 rather than a
  // failed foreign key.
  const $serviceHookColumns = async (
    hook: TAgentVaultServiceHookInput | null,
    projectId: string,
    tx: Knex
  ): Promise<{ columns: TServiceHookColumns; hook: TAgentVaultServiceHookView | null }> => {
    if (!hook) return { columns: NO_SERVICE_HOOK, hook: null };
    const row = await agentVaultHookDAL.findByNameForService({ name: hook.name, projectId }, tx);
    if (!row) throw hookNotFoundByName(hook.name);
    const columns = toServiceHookColumns(row.id, hook);
    return { columns, hook: { id: row.id, name: row.name, ...pickHookNarrowing(columns) } };
  };

  const createService = async ({
    accessBundleIds = [],
    type,
    name,
    description,
    hostPattern: requestedHostPattern,
    serverUrl,
    transport,
    host,
    port,
    nativePort,
    database,
    tls,
    allowedMethods,
    allowedPathPrefixes,
    allowedTools,
    responseMasking,
    credential,
    customHeaders,
    substitutions,
    hook,
    ...rest
  }: TCreateServiceDTO) => {
    const permission = await requireServiceWrite(rest);
    assertOauthConnectedByUser(rest.ctx, credential);
    const bundles = await findBundlesInProject(rest.projectId, accessBundleIds);

    const serviceType = getAgentVaultServiceType(type);
    if (hook) {
      await $checkServiceHook(hook, {
        permission,
        projectId: rest.projectId,
        orgId: rest.ctx.org.id,
        service: { name, type: serviceType.type }
      });
    }
    assertServiceFieldsSupported(serviceType, {
      hostPattern: requestedHostPattern,
      allowedMethods,
      allowedPathPrefixes,
      allowedTools,
      customHeaders,
      substitutions,
      responseMasking,
      serverUrl,
      transport,
      host,
      port,
      nativePort,
      database,
      tls
    });
    assertCredentialTypeSupported(serviceType, credential.type);
    const serviceConfig = buildServiceConfig(serviceType, {
      serverUrl,
      transport,
      host,
      port,
      nativePort,
      database,
      tls: toNativeTlsConfigInput(tls)
    });
    const hostPattern = resolveServiceHostPattern(serviceType, serviceConfig, requestedHostPattern);
    if (credential.type === AgentVaultCredentialType.GitHubApp) {
      assertGitHubServiceDestination(hostPattern, {
        hook: Boolean(hook),
        customHeaders: Boolean(customHeaders?.length),
        substitutions: Boolean(substitutions?.length)
      });
      await deps.agentVaultGitHubService.validateServiceCredential(credential, rest.projectId, rest.ctx);
    }

    if (await agentVaultServiceDAL.findByNameInProject({ name, projectId: rest.projectId })) {
      throw serviceNameTaken(name);
    }

    await checkHostPatternConflicts({ accessBundles: bundles, hostPattern });

    const { idOfKey, variableIds } = await loadProjectVariables({ projectId: rest.projectId, permission }, [
      ...credentialReferenceTexts(credential),
      ...(customHeaders ?? []).map((header) => ({ label: `The custom header '${header.name}'`, text: header.value })),
      ...(substitutions ?? []).map((substitution) => ({
        label: `The substitution for '${substitution.placeholder}'`,
        text: substitution.value
      }))
    ]);
    const store = (text: string) => toStoredVariableReferences(text, idOfKey);
    const oauthVariable =
      credential.type === AgentVaultCredentialType.OAuth && credential.variable
        ? await findOauthVariableForCredential({ projectId: rest.projectId, permission }, credential.variable)
        : null;

    // Encrypt before the lock: KMS is a network call and the transaction has to stay short.
    const split =
      credential.type === AgentVaultCredentialType.OAuth
        ? null
        : splitCredential(storeCredentialReferences(credential, store));
    if (split && isNativeServiceType(serviceType.type)) assertNativeBasicHasUsername(split);
    if (split && serviceType.type === AgentVaultServiceType.Redis) assertRedisUserHasPassword(split);
    assertCustomHeadersDoNotShadowCredential(split ? split.config : { type: credential.type }, customHeaders);
    const secret = split?.secret ?? null;

    const { encryptor } = await getProjectCipher(rest.projectId);
    const seal = (value: string) => encryptor({ plainText: Buffer.from(JSON.stringify({ value })) }).cipherTextBlob;
    // Stored once, so the sealed text and the references read off it are the same string.
    const storedCustomHeaderValues = (customHeaders ?? []).map((header) => store(header.value));
    const storedSubstitutionValues = (substitutions ?? []).map((substitution) => store(substitution.value));
    const customHeaderRows = (customHeaders ?? []).map((header, position) => ({
      name: header.name,
      prefix: header.prefix ?? "",
      position,
      encryptedValue: seal(storedCustomHeaderValues[position])
    }));
    const substitutionRows = (substitutions ?? []).map((substitution, position) => ({
      placeholder: substitution.placeholder,
      surfaces: substitution.surfaces,
      position,
      encryptedValue: seal(storedSubstitutionValues[position])
    }));

    let memberOauth: Awaited<ReturnType<typeof agentVaultOauthService.prepareMemberOauth>> | null = null;
    if (credential.type === AgentVaultCredentialType.OAuth && memberFieldsOf(credential)) {
      const target = { type: serviceType.type, config: serviceConfig };
      const memberSettings = memberOauthSettingsOf({ credential, target });
      memberOauth = await agentVaultOauthService.prepareMemberOauth(
        memberSettings
          ? { settings: memberSettings, target, clientSecret: credential.clientSecret }
          : {
              serverUrl: serviceConfig.serverUrl!,
              clientId: credential.clientId,
              clientSecret: credential.clientSecret
            }
      );
    }
    const ownOauth =
      credential.type === AgentVaultCredentialType.OAuth &&
      !memberOauth &&
      !credential.authorizationId &&
      !oauthVariable
        ? await prepareOwnOauth({
            credential,
            target: { type: serviceType.type, config: serviceConfig },
            projectId: rest.projectId
          })
        : null;
    const oauth =
      credential.type === AgentVaultCredentialType.OAuth && credential.authorizationId
        ? await claimOauthCredential({
            projectId: rest.projectId,
            ctx: rest.ctx,
            serverUrl: getServiceServerUrl(serviceConfig),
            authorizationId: credential.authorizationId
          })
        : null;
    const credentialConfig: TAgentVaultCredentialConfig =
      oauth?.config ??
      ownOauth?.config ??
      memberOauth?.config ??
      (oauthVariable ? oauthVariableCredentialConfigOf(oauthVariable.id) : split!.config);
    const memberProvidedFields = memberOauth
      ? [AgentVaultVariableReferenceField.CredentialValue]
      : (split?.memberProvidedFields ?? null);
    let encryptedCredential: Buffer | null = null;
    if (oauth) encryptedCredential = oauth.encryptedCredential;
    else if (ownOauth) encryptedCredential = ownOauth.encryptedCredential ?? null;
    else if (memberOauth?.clientSecret) {
      encryptedCredential = encryptor({
        plainText: Buffer.from(JSON.stringify({ clientSecret: memberOauth.clientSecret }))
      }).cipherTextBlob;
    } else if (secret)
      encryptedCredential = encryptor({ plainText: Buffer.from(JSON.stringify(secret)) }).cipherTextBlob;

    // The pre-checks above are only a fast failure. The authoritative ones run under the project's service-name lock and
    // the bundle row locks, because no database constraint can express host-pattern overlap.
    const write = () =>
      agentVaultServiceDAL.transaction(async (tx) => {
        await lockServiceNames(rest.projectId, tx);
        for (const bundle of [...bundles].sort((a, b) => a.id.localeCompare(b.id))) {
          // eslint-disable-next-line no-await-in-loop
          const locked = await agentVaultAccessBundleDAL.lockByIdInProject(
            { id: bundle.id, projectId: rest.projectId },
            tx
          );
          if (!locked) throw new NotFoundError({ message: `Access bundle with ID '${bundle.id}' not found` });
        }
        await checkHostPatternConflicts({ accessBundles: bundles, hostPattern }, tx);
        const serviceHook = hook ? await $serviceHookColumns(hook, rest.projectId, tx) : undefined;

        const created = await agentVaultServiceDAL.create(
          {
            projectId: rest.projectId,
            name,
            description: description ?? null,
            type: serviceType.type,
            config: serviceConfig,
            hostPattern,
            allowedMethods: allowedMethods ?? null,
            allowedPathPrefixes: allowedPathPrefixes ?? null,
            allowedTools: allowedTools ?? null,
            responseMasking: responseMasking ?? null,
            credentialType: credential.type,
            credentialConfig,
            ...(credential.type === AgentVaultCredentialType.GitHubApp
              ? { githubConnectionId: credential.connectionId }
              : {}),
            encryptedCredential,
            memberProvidedFields,
            ...serviceHook?.columns
          },
          tx
        );

        const insertedCustomHeaders = customHeaderRows.length
          ? await agentVaultServiceCustomHeaderDAL.insertMany(
              customHeaderRows.map((row) => ({ ...row, serviceId: created.id })),
              tx
            )
          : [];
        const insertedSubstitutions = substitutionRows.length
          ? await agentVaultServiceSubstitutionDAL.insertMany(
              substitutionRows.map((row) => ({ ...row, serviceId: created.id })),
              tx
            )
          : [];

        const referenceRows = [
          ...credentialReferenceRowsOf(created.id, secret, variableIds),
          ...(oauthVariable ? [oauthVariableReferenceRow(created.id, oauthVariable.id)] : []),
          ...insertedCustomHeaders.flatMap((row) =>
            referenceRowsOf(
              created.id,
              { field: AgentVaultVariableReferenceField.CustomHeader, customHeaderId: row.id },
              storedCustomHeaderValues[row.position],
              variableIds
            )
          ),
          ...insertedSubstitutions.flatMap((row) =>
            referenceRowsOf(
              created.id,
              { field: AgentVaultVariableReferenceField.Substitution, substitutionId: row.id },
              storedSubstitutionValues[row.position],
              variableIds
            )
          )
        ];
        await insertReferenceRows(rest.projectId, referenceRows, tx);
        const variableReferences = referenceRows.length
          ? await agentVaultServiceVariableReferenceDAL.findByServiceIds([created.id], tx)
          : [];
        await agentVaultServiceDAL.insertLinks(
          bundles.map((bundle) => ({ accessBundleId: bundle.id, serviceId: created.id })),
          tx
        );

        return {
          created,
          insertedCustomHeaders,
          insertedSubstitutions,
          variableReferences,
          hook: serviceHook?.hook ?? null
        };
      });

    let result;
    try {
      result = await write();
    } catch (err) {
      await oauth?.claim.restore();
      if (isUniqueViolation(err)) {
        throw serviceNameTaken(name);
      }
      if (
        hasPostgresConstraintViolation(
          err,
          DatabaseErrorCode.ForeignKeyViolation,
          VARIABLE_REFERENCE_VARIABLE_FOREIGN_KEY
        )
      ) {
        throw new BadRequestError({ message: VARIABLE_DELETED_DURING_SAVE_MESSAGE });
      }
      throw err;
    }

    return {
      service: {
        ...projectService(
          result.created as TAgentVaultCatalogService,
          result.insertedCustomHeaders,
          result.insertedSubstitutions,
          result.variableReferences,
          await loadOauthVariables(rest.projectId, [result.created])
        ),
        ...(serviceVisibilityOf(permission).canReadHooks ? { hook: result.hook } : {}),
        accessBundles: bundles
      }
    };
  };

  const updateService = async ({
    serviceId,
    type,
    name,
    description,
    credential,
    customHeaders: sentCustomHeaders,
    hostPattern: sentHostPattern,
    serverUrl: sentServerUrl,
    transport: sentTransport,
    host: sentHost,
    port: sentPort,
    nativePort: sentNativePort,
    database: sentDatabase,
    tls: sentTls,
    allowedMethods: sentAllowedMethods,
    allowedPathPrefixes: sentAllowedPathPrefixes,
    allowedTools: sentAllowedTools,
    responseMasking: sentResponseMasking,
    substitutions: sentSubstitutions,
    hook,
    ...rest
  }: TUpdateServiceDTO) => {
    const permission = await requireServiceWrite(rest);
    assertOauthConnectedByUser(rest.ctx, credential);

    const service = await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId: rest.projectId });
    if (!service) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
    const bundlesOf = async (tx?: Knex) =>
      (await agentVaultServiceDAL.findBundlesForServices([service.id], null, tx)).get(service.id) ?? [];

    const serviceType = getAgentVaultServiceType(service.type);
    if (type !== service.type) {
      throw new BadRequestError({
        message: `The service '${service.name}' is ${serviceType.article.toLowerCase()} ${serviceType.label} service, so send 'type': '${service.type}'. A service's type can't be changed; create a new service of the other type instead.`
      });
    }
    const sentFields = dropReadBackServiceFields(
      serviceType,
      {
        hostPattern: sentHostPattern,
        serverUrl: sentServerUrl,
        transport: sentTransport,
        host: sentHost,
        port: sentPort,
        nativePort: sentNativePort,
        database: sentDatabase,
        tls: sentTls,
        allowedMethods: sentAllowedMethods,
        allowedPathPrefixes: sentAllowedPathPrefixes,
        allowedTools: sentAllowedTools,
        customHeaders: sentCustomHeaders,
        substitutions: sentSubstitutions,
        responseMasking: sentResponseMasking
      },
      service.hostPattern ?? null
    );
    // The schema's check sees the read-back fields too, so a request holding only those reaches here with nothing to
    // change.
    if ([name, description, credential, hook, ...Object.values(sentFields)].every((value) => value === undefined)) {
      throw new BadRequestError({ message: "Provide at least one field besides 'type' to update" });
    }
    if (hook) {
      await $checkServiceHook(hook, {
        permission,
        projectId: rest.projectId,
        orgId: rest.ctx.org.id,
        service: { name: name ?? service.name, type: serviceType.type },
        current: service
      });
    }
    const requestedHostPattern = sentFields.hostPattern ?? undefined;
    const { allowedMethods, allowedPathPrefixes, allowedTools, customHeaders, substitutions, responseMasking } =
      sentFields;
    if (responseMasking) {
      const stored = parseStoredResponseMasking(service.responseMasking);
      const tooComplex = findTooComplexAddedPattern(
        responseMasking.patterns,
        stored && stored !== "invalid" ? stored.patterns : []
      );
      if (tooComplex) throw new BadRequestError({ message: tooComplex });
    }
    const serverUrl = sentFields.serverUrl ?? undefined;
    const transport = sentFields.transport ?? undefined;
    const host = sentFields.host ?? undefined;
    const port = sentFields.port ?? undefined;
    // Kept as null, which removes a stored native port.
    const { nativePort } = sentFields;
    const database = sentFields.database ?? undefined;
    const tls = toNativeTlsConfigInput(sentFields.tls ?? undefined);
    assertServiceFieldsSupported(serviceType, {
      hostPattern: requestedHostPattern,
      allowedMethods,
      allowedPathPrefixes,
      allowedTools,
      customHeaders,
      substitutions,
      responseMasking,
      serverUrl,
      transport,
      host,
      port,
      nativePort,
      database,
      tls
    });
    if (credential) assertCredentialTypeSupported(serviceType, credential.type);
    if (credential?.type === AgentVaultCredentialType.GitHubApp) {
      await deps.agentVaultGitHubService.validateServiceCredential(credential, rest.projectId, rest.ctx);
    }

    // The fields of the type's config this request sent. Ones left out keep their stored value, so the config
    // is merged here for the fast checks and again under the lock against the row read there.
    const configUpdate = shake(
      { serverUrl, transport, host, port, nativePort, database, tls },
      (value) => value === undefined
    );
    const hasConfigUpdate = Object.keys(configUpdate).length > 0;
    const deriveHostPattern = (config: TAgentVaultServiceConfig) =>
      resolveServiceHostPattern(serviceType, config, requestedHostPattern);
    const serviceConfig = hasConfigUpdate ? buildServiceConfig(serviceType, configUpdate, service.config) : undefined;
    const hostPattern =
      serviceConfig && serviceType.deriveHostPattern ? deriveHostPattern(serviceConfig) : requestedHostPattern;

    const storedMemberOauth = isMemberProvidedOauth(service)
      ? (service.credentialConfig as TAgentVaultOauthMemberConfig)
      : undefined;
    // The service's own sign-in, while it holds tokens. An OAuth variable's tokens aren't bound to the service's server.
    const storedOauth =
      isOwnServiceOauth(service) && !isServiceOauthNotConnected(service)
        ? (service.credentialConfig as TAgentVaultOauthConfig)
        : undefined;
    const oauthAuthorizationId =
      credential?.type === AgentVaultCredentialType.OAuth ? credential.authorizationId : undefined;
    const oauthVariableKey = credential?.type === AgentVaultCredentialType.OAuth ? credential.variable : undefined;
    const storedServerUrl = getServiceServerUrl(service.config);
    const serverUrlChanged = serverUrl !== undefined && serverUrl !== storedServerUrl;
    // Whether each member signs in once this update is applied. Their tokens are bound to the server and client, so
    // the service keeps no tokens of its own that a server change would need reauthorized.
    const endsMemberOauth = credential
      ? credential.type === AgentVaultCredentialType.OAuth && Boolean(nextMemberFieldsOf(credential, service)?.length)
      : Boolean(storedMemberOauth);
    const sendsOwnOauth =
      credential?.type === AgentVaultCredentialType.OAuth &&
      (sendsOauthSettings(credential) ||
        sendsOauthTokens(credential) ||
        credential.clientId !== undefined ||
        credential.clientSecret !== undefined);
    // An OAuth credential sent with nothing in it keeps what is stored, so it stays on an OAuth variable it uses.
    const keepsVariable =
      isVariableOauth(service) &&
      credential?.type === AgentVaultCredentialType.OAuth &&
      !oauthAuthorizationId &&
      !endsMemberOauth &&
      !sendsOwnOauth;
    const staysOwnOauth = credential
      ? credential.type === AgentVaultCredentialType.OAuth && !oauthVariableKey && !keepsVariable && !endsMemberOauth
      : Boolean(storedOauth);
    const memberTarget = { type: serviceType.type, config: serviceConfig ?? service.config };
    const memberSettings = endsMemberOauth
      ? memberOauthSettingsOf({
          credential: credential?.type === AgentVaultCredentialType.OAuth ? credential : undefined,
          target: memberTarget,
          stored: service
        })
      : undefined;
    // Tokens are bound to the MCP server they were authorized for. One without tokens yet can move freely.
    if (
      serverUrlChanged &&
      storedOauth &&
      staysOwnOauth &&
      !oauthAuthorizationId &&
      !(credential?.type === AgentVaultCredentialType.OAuth && sendsOauthTokens(credential))
    ) {
      throw new BadRequestError({ message: OAUTH_SERVER_URL_NEEDS_AUTHORIZATION_MESSAGE });
    }

    if (name && name !== service.name) {
      if (await agentVaultServiceDAL.findByNameInProject({ name, projectId: rest.projectId })) {
        throw serviceNameTaken(name);
      }
    }

    if (hostPattern && hostPattern !== service.hostPattern) {
      await checkHostPatternConflicts({
        accessBundles: await bundlesOf(),
        hostPattern,
        excludeServiceId: service.id
      });
    }

    // A basic update that rewrites the secret keeps any admin half it left out from the sealed secret read here,
    // before the lock, so the write re-checks under the lock that nothing replaced it since. A half that was
    // member-provided has nothing stored to keep.
    const previousMemberFields = (service.memberProvidedFields ?? []) as TAgentVaultMemberProvidedField[];
    const nextMemberFields = credential ? nextMemberFieldsOf(credential, service) : null;
    const credentialTypeChanged = credential !== undefined && credential.type !== service.credentialType;
    const memberFieldsChanged =
      credentialTypeChanged ||
      (credential !== undefined && !sameMemberProvidedFields(nextMemberFields, previousMemberFields));
    const needsStoredSecret = credential !== undefined && needsStoredSecretFor(credential, service);
    const storedSecretCipher = needsStoredSecret ? await getProjectCipher(rest.projectId) : null;
    const storedSecret = storedSecretCipher
      ? (JSON.parse(
          storedSecretCipher.decryptor({ cipherTextBlob: service.encryptedCredential! }).toString("utf-8")
        ) as Record<string, string>)
      : null;

    // Only the values that arrived. One left out keeps what is sealed, and so keeps its references.
    const { idOfKey, variableIds } = await loadProjectVariables(
      { projectId: rest.projectId, permission },
      [
        ...(credential ? credentialReferenceTexts(credential) : []),
        ...(customHeaders ?? []).flatMap((header) =>
          header.value === undefined ? [] : [{ label: `The custom header '${header.name}'`, text: header.value }]
        ),
        ...(substitutions ?? []).flatMap((substitution) =>
          substitution.value === undefined
            ? []
            : [{ label: `The substitution for '${substitution.placeholder}'`, text: substitution.value }]
        )
      ],
      storedSecret ? Object.values(storedSecret) : []
    );
    const store = (text: string) => toStoredVariableReferences(text, idOfKey);
    const oauthVariable = oauthVariableKey
      ? await findOauthVariableForCredential({ projectId: rest.projectId, permission }, oauthVariableKey)
      : null;

    let credentialUpdate = {};
    // Undefined leaves the sealed secret, and the references read off it, as they are.
    let writtenSecret: TCredentialWrite["secret"];
    let credentialReplaced = false;
    let effectiveCredentialConfig = service.credentialConfig as TAgentVaultCredentialConfig;
    // A new OAuth authorization is claimed right before the write.
    if (credential && credential.type !== AgentVaultCredentialType.OAuth) {
      const { config, secret, memberProvidedFields } = mergeCredential(
        storeCredentialReferences(credential, store),
        service,
        storedSecret
      );
      let encryptedCredential: Buffer | null | undefined;
      if (secret === null) encryptedCredential = null;
      if (secret) {
        const { encryptor } = storedSecretCipher ?? (await getProjectCipher(rest.projectId));
        encryptedCredential = encryptor({ plainText: Buffer.from(JSON.stringify(secret)) }).cipherTextBlob;
      }
      if (isNativeServiceType(serviceType.type)) assertNativeBasicHasUsername({ config, secret, memberProvidedFields });
      if (serviceType.type === AgentVaultServiceType.Redis) {
        assertRedisUserHasPassword({ config, secret, memberProvidedFields });
      }
      writtenSecret = secret;
      credentialReplaced = isStoredSecretReplaced(credential, service, secret);

      credentialUpdate = {
        credentialType: credential.type,
        credentialConfig: config,
        memberProvidedFields,
        ...(encryptedCredential === undefined ? {} : { encryptedCredential })
      };
      effectiveCredentialConfig = config;
    }

    let memberOauth: Awaited<ReturnType<typeof agentVaultOauthService.prepareMemberOauth>> | null = null;
    let oauthMembersRebound = false;
    let memberCarriesOwnSecret = false;
    if (endsMemberOauth && (credential?.type === AgentVaultCredentialType.OAuth || serverUrlChanged)) {
      const oauthCredential = credential?.type === AgentVaultCredentialType.OAuth ? credential : undefined;
      memberOauth = await agentVaultOauthService.prepareMemberOauth(
        memberSettings
          ? { settings: memberSettings, target: memberTarget, clientSecret: oauthCredential?.clientSecret }
          : {
              serverUrl: getServiceServerUrl(serviceConfig ?? service.config)!,
              clientId:
                oauthCredential?.registration === AgentVaultOauthRegistration.Dynamic ||
                oauthCredential?.clientId === null
                  ? null
                  : (oauthCredential?.clientId ?? storedMemberOauth?.clientId ?? null),
              clientSecret: oauthCredential?.clientSecret
            }
      );
      const { sameClient, membersRebound } = memberOauthChangeOf({
        next: memberOauth.config,
        stored: storedMemberOauth,
        clientSecretSent: oauthCredential?.clientSecret !== undefined,
        target: memberTarget,
        storedTarget: service
      });
      // A stored secret only goes where it went before: never to another issuer or token endpoint. A public client
      // sends none, so its stored one just goes.
      const sendsStoredSecret =
        !memberOauth.clientSecret &&
        memberOauth.config.registration === AgentVaultOauthRegistration.Manual &&
        memberOauth.config.settings?.tokenEndpointAuthMethod !== AgentVaultOauthClientAuthMethod.None &&
        Boolean(service.encryptedCredential);
      if (
        storedMemberOauth &&
        !sameClient &&
        sendsStoredSecret &&
        memberOauth.config.clientId === storedMemberOauth.clientId
      ) {
        throw new BadRequestError({ message: MEMBER_OAUTH_SECRET_MOVED_MESSAGE });
      }
      // A switch from the service's own sign-in keeps its client's secret for the members' sign-ins.
      const ownSettings =
        !storedMemberOauth && isOwnServiceOauth(service)
          ? serviceOauthSettingsOf(
              service.credentialConfig as TAgentVaultOauthServiceConfig | TAgentVaultOauthServiceNotConnectedConfig
            )
          : null;
      const ownClientSecret =
        ownSettings &&
        sendsStoredSecret &&
        memberOauth.config.settings &&
        memberOauth.config.clientId === ownSettings.clientId
          ? (
              JSON.parse(
                (await getProjectCipher(rest.projectId))
                  .decryptor({ cipherTextBlob: service.encryptedCredential! })
                  .toString("utf-8")
              ) as { clientSecret?: string }
            ).clientSecret
          : undefined;
      // Unchanged settings can still lead to another issuer once the provider names a new one.
      const ownIssuer = isServiceOauthNotConnected(service)
        ? null
        : (service.credentialConfig as TAgentVaultOauthServiceConfig).issuer;
      if (
        ownClientSecret &&
        (isServiceOauthClientChanged(
          { settings: ownSettings!, service },
          { settings: memberOauth.config.settings!, service: memberTarget }
        ) ||
          (ownIssuer !== null && ownIssuer !== memberOauth.config.issuer))
      ) {
        throw new BadRequestError({ message: MEMBER_OAUTH_SECRET_MOVED_MESSAGE });
      }
      oauthMembersRebound = membersRebound;

      // The admin-entered client's secret is kept unless one was sent or the client changed. Anything else the row
      // sealed (a shared sign-in's tokens, a bearer token) goes.
      let encryptedCredential: Buffer | null | undefined = null;
      const memberClientSecret = memberOauth.clientSecret ?? ownClientSecret;
      if (memberClientSecret) {
        const { encryptor } = await getProjectCipher(rest.projectId);
        encryptedCredential = encryptor({
          plainText: Buffer.from(JSON.stringify({ clientSecret: memberClientSecret }))
        }).cipherTextBlob;
        memberCarriesOwnSecret = !memberOauth.clientSecret;
      } else if (sameClient && memberOauth.config.registration === AgentVaultOauthRegistration.Manual) {
        encryptedCredential = undefined;
      }
      credentialUpdate = {
        credentialType: AgentVaultCredentialType.OAuth,
        credentialConfig: memberOauth.config,
        memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue],
        ...(encryptedCredential === undefined ? {} : { encryptedCredential })
      };
      effectiveCredentialConfig = memberOauth.config;
      if (!storedMemberOauth) writtenSecret = null;
      credentialReplaced =
        encryptedCredential !== undefined && (Boolean(service.encryptedCredential) || encryptedCredential !== null);
    }

    if (oauthVariable) {
      credentialUpdate = {
        credentialType: AgentVaultCredentialType.OAuth,
        credentialConfig: oauthVariableCredentialConfigOf(oauthVariable.id),
        encryptedCredential: null,
        memberProvidedFields: null
      };
      effectiveCredentialConfig = oauthVariableCredentialConfigOf(oauthVariable.id);
      // Clears the credential's reference rows, and the variable's row is written again with them.
      writtenSecret = null;
      credentialReplaced = Boolean(service.encryptedCredential) || oauthVariableIdOf(service) !== oauthVariable.id;
    }

    const cipherForTransformations =
      customHeaders?.length || substitutions?.length ? await getProjectCipher(rest.projectId) : null;
    const seal = (storedValue: string | undefined) =>
      storedValue === undefined
        ? undefined
        : cipherForTransformations!.encryptor({ plainText: Buffer.from(JSON.stringify({ value: storedValue })) })
            .cipherTextBlob;

    // Stored once, so the sealed text and the references read off it are the same string.
    const storedCustomHeaderValues = (customHeaders ?? []).map((header) =>
      header.value === undefined ? undefined : store(header.value)
    );
    const storedSubstitutionValues = (substitutions ?? []).map((substitution) =>
      substitution.value === undefined ? undefined : store(substitution.value)
    );

    const customHeaderWrites: TTransformationWrite<{ name: string; prefix: string }>[] | undefined = customHeaders?.map(
      (header, index) => ({
        id: header.id,
        naturalKey: header.name.toLowerCase(),
        label: header.name,
        // An omitted prefix is cleared, not kept: it comes back in the response so a caller can resend it,
        // which is the thing a sealed value can never do.
        columns: { name: header.name, prefix: header.prefix ?? "" },
        encryptedValue: seal(storedCustomHeaderValues[index])
      })
    );

    const substitutionWrites:
      | TTransformationWrite<{ placeholder: string; surfaces: AgentVaultSubstitutionSurface[] }>[]
      | undefined = substitutions?.map((substitution, index) => ({
      id: substitution.id,
      naturalKey: substitution.placeholder,
      label: substitution.placeholder,
      columns: { placeholder: substitution.placeholder, surfaces: substitution.surfaces },
      encryptedValue: seal(storedSubstitutionValues[index])
    }));

    let ownOauthCredential: Extract<TAgentVaultCredentialUpdate, { type: AgentVaultCredentialType.OAuth }> | undefined;
    if (credential?.type === AgentVaultCredentialType.OAuth && staysOwnOauth && !oauthAuthorizationId) {
      ownOauthCredential = credential;
    } else if (!credential && serverUrlChanged && isOwnServiceOauth(service) && isServiceOauthNotConnected(service)) {
      // A secret kept for the provider found from the old server must not go to the one the new server points at.
      ownOauthCredential = { type: AgentVaultCredentialType.OAuth };
    }
    const ownOauth = ownOauthCredential
      ? await prepareOwnOauth({
          credential: ownOauthCredential,
          target: { type: serviceType.type, config: serviceConfig ?? service.config },
          stored: service,
          projectId: rest.projectId
        })
      : null;
    if (ownOauth) {
      credentialUpdate = {
        credentialType: AgentVaultCredentialType.OAuth,
        credentialConfig: ownOauth.config,
        memberProvidedFields: null,
        ...(ownOauth.encryptedCredential === undefined ? {} : { encryptedCredential: ownOauth.encryptedCredential })
      };
      effectiveCredentialConfig = ownOauth.config;
      // Clears the references of a credential it replaces, such as a bearer token's.
      if (!isOwnServiceOauth(service)) writtenSecret = null;
      credentialReplaced =
        ownOauth.encryptedCredential !== undefined &&
        (Boolean(service.encryptedCredential) || ownOauth.encryptedCredential !== null);
    }

    const oauth = oauthAuthorizationId
      ? await claimOauthCredential({
          projectId: rest.projectId,
          ctx: rest.ctx,
          serviceId: service.id,
          serverUrl: getServiceServerUrl(serviceConfig ?? service.config),
          authorizationId: oauthAuthorizationId,
          previousRequiredScopes: storedOauth?.requiredScopes
        })
      : null;
    if (oauth) {
      credentialUpdate = {
        credentialType: AgentVaultCredentialType.OAuth,
        credentialConfig: oauth.config,
        encryptedCredential: oauth.encryptedCredential,
        memberProvidedFields: null
      };
      // Clears the old credential's variable references, since OAuth tokens never hold one.
      writtenSecret = null;
      credentialReplaced = true;
      effectiveCredentialConfig = oauth.config;
    }

    // Every rule about a save that committed between the read above and the bundle lock, run against the one row
    // read under the lock. That save may have moved the service, retyped or rotated its credential, or
    // reauthorized it, and writing over it from the first read would undo it. Pure, so it can't touch the database.
    const reconcileWithLockedRow = (locked: TAgentVaultServices) => {
      const lockedOauth =
        isOwnServiceOauth(locked) && !isServiceOauthNotConnected(locked)
          ? (locked.credentialConfig as TAgentVaultOauthConfig)
          : undefined;
      let lockedServiceConfig = serviceConfig;
      let lockedHostPattern = hostPattern;
      let lockedCredentialUpdate = credentialUpdate;
      let lockedCredentialConfig = locked.credentialConfig as TAgentVaultCredentialConfig;

      if (hasConfigUpdate) {
        lockedServiceConfig = buildServiceConfig(serviceType, configUpdate, locked.config);
        if (serviceType.deriveHostPattern) lockedHostPattern = deriveHostPattern(lockedServiceConfig);
        // An edit that keeps the tokens must still point at the server they were authorized for.
        if (
          lockedOauth &&
          !oauth &&
          !memberOauth &&
          !oauthVariable &&
          (!ownOauth || ownOauth.keepsTokens) &&
          (!credential || credential.type === AgentVaultCredentialType.OAuth)
        ) {
          checkOauthServerUnderLock({
            requestedServerUrl: serverUrl,
            readServerUrl: storedServerUrl,
            effectiveServerUrl: getServiceServerUrl(lockedServiceConfig),
            // An HTTP service's tokens record the URL its provider was discovered from, which is not where they go.
            lockedOauth: { serverUrl: locked.type === AgentVaultServiceType.Mcp ? lockedOauth.serverUrl : null }
          });
        }
      }

      // A save that leaves the members' sign-in alone must not move the service off the server it is bound to.
      if (
        lockedServiceConfig &&
        !memberOauth &&
        !oauth &&
        !credential &&
        isMemberProvidedOauth(locked) &&
        getServiceServerUrl(lockedServiceConfig) !== (locked.credentialConfig as TAgentVaultOauthMemberConfig).serverUrl
      ) {
        throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
      }

      // The members' sign-in was checked against the first read's server and client, and decides whose connections
      // go, so a save that changed either since must not be written over.
      if (
        memberOauth &&
        storedMemberOauth &&
        (!isMemberProvidedOauth(locked) || memberOauthSetupOf(locked) !== memberOauthSetupOf(service))
      ) {
        throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
      }
      // A service switched to member sign-in has no stored member config to compare, but its sign-in was still
      // prepared for the first read's server.
      if (memberOauth && memberOauth.config.serverUrl !== getServiceServerUrl(lockedServiceConfig ?? locked.config)) {
        throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
      }
      // The own client's secret was read off the first read, so a secret saved or refreshed since must not be replaced.
      if (memberCarriesOwnSecret && !locked.encryptedCredential?.equals(service.encryptedCredential!)) {
        throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
      }
      if (memberOauth) lockedCredentialConfig = effectiveCredentialConfig;

      // A server move can write an own sign-in the request never sent, prepared from the first read like a sent one.
      if (credential || ownOauthCredential) {
        // The credential was merged against the first read, whose type decided how the request reads. Writing
        // over a newer one would set a half this request left out back to an older value.
        const secretChanged =
          storedSecret !== null && !locked.encryptedCredential?.equals(service.encryptedCredential!);
        if (
          locked.credentialType !== service.credentialType ||
          !sameMemberProvidedFields(locked.memberProvidedFields, service.memberProvidedFields) ||
          secretChanged
        ) {
          throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
        }
        lockedCredentialConfig = effectiveCredentialConfig;
        // An SSH key save that writes no secret took its config from the first read, whose `hasCertificate` may no
        // longer describe the secret a concurrent save sealed. A removal of a certificate this request never saw
        // can't be applied to it.
        if (credential?.type === AgentVaultCredentialType.SshKey && writtenSecret === undefined) {
          const sshKeyChanged =
            storedHasCertificate(locked) !== storedHasCertificate(service) ||
            !locked.encryptedCredential?.equals(service.encryptedCredential!);
          if (credential.certificate === null && sshKeyChanged) {
            throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
          }
          lockedCredentialConfig = locked.credentialConfig as TAgentVaultCredentialConfig;
          lockedCredentialUpdate = { ...credentialUpdate, credentialConfig: lockedCredentialConfig };
        }
        if (oauth && credential?.type === AgentVaultCredentialType.OAuth) {
          // The claim checked the server URL of the first read; these tokens must never reach another host.
          const requiredScopes = checkOauthClaimUnderLock({
            authorizedServerUrl: oauth.claim.record.serverUrl,
            authorizedServiceType: oauth.claim.record.serviceType,
            authorizedIssuer: oauth.claim.record.issuer,
            lockedServerUrl: getServiceServerUrl(lockedServiceConfig ?? locked.config),
            readOauth: storedOauth,
            lockedOauth
          });
          const rebuilt = oauth.rebuild(requiredScopes);
          lockedCredentialUpdate = {
            credentialType: AgentVaultCredentialType.OAuth,
            credentialConfig: rebuilt.config,
            encryptedCredential: rebuilt.encryptedCredential,
            memberProvidedFields: null
          };
          lockedCredentialConfig = rebuilt.config;
        }
        // Imported tokens were prepared for the server of the first read and must never reach another one.
        if (
          ownOauth?.imported &&
          getServiceServerUrl(serviceConfig ?? service.config) !==
            getServiceServerUrl(lockedServiceConfig ?? locked.config)
        ) {
          throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
        }
        // Worked out from the first read's own sign-in: one a save or sign-in has changed since must not be written over.
        if (ownOauth && isOwnServiceOauth(service)) {
          const settingsOf = (row: TAgentVaultServices) =>
            serviceOauthSettingsOf(
              row.credentialConfig as TAgentVaultOauthServiceConfig | TAgentVaultOauthServiceNotConnectedConfig
            );
          if (
            !isOwnServiceOauth(locked) ||
            isServiceOauthNotConnected(locked) !== isServiceOauthNotConnected(service) ||
            !sameServiceOauthSettings(settingsOf(locked), settingsOf(service))
          ) {
            throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
          }
          // The client secret resealed from the first read must still be the stored one, or a secret saved since
          // would be written over with the old one.
          if (ownOauth.reusesStoredSecret && !locked.encryptedCredential?.equals(service.encryptedCredential!)) {
            throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
          }
          if (ownOauth.keepsTokens) {
            // A new client secret was sealed with the tokens of the first read, so they must still be the stored ones.
            if (ownOauth.encryptedCredential && !locked.encryptedCredential?.equals(service.encryptedCredential!)) {
              throw new ConflictError({ message: CREDENTIAL_CHANGED_DURING_SAVE_MESSAGE });
            }
            // Otherwise the locked row's tokens stay, a refresh's since the first read included.
            lockedCredentialConfig = {
              ...(locked.credentialConfig as TAgentVaultOauthServiceConfig),
              settings: ownOauth.settings
            } as TAgentVaultCredentialConfig;
            lockedCredentialUpdate = { ...lockedCredentialUpdate, credentialConfig: lockedCredentialConfig };
          }
        }
      }

      return {
        serviceConfig: lockedServiceConfig,
        hostPattern: lockedHostPattern,
        credentialUpdate: lockedCredentialUpdate,
        credentialConfig: lockedCredentialConfig
      };
    };

    // Same lock as create, and below the credential work so no KMS call sits inside the transaction.
    const write = () =>
      agentVaultServiceDAL.transaction(async (tx) => {
        // Links change only under this lock, so the bundles read next stay the service's until commit.
        await lockServiceNames(rest.projectId, tx);
        const bundles = await bundlesOf(tx);
        for (const bundle of [...bundles].sort((a, b) => a.id.localeCompare(b.id))) {
          // eslint-disable-next-line no-await-in-loop
          await agentVaultAccessBundleDAL.lockByIdInProject({ id: bundle.id, projectId: rest.projectId }, tx);
        }

        const locked = await agentVaultServiceDAL.lockByIdInProject({ id: service.id, projectId: rest.projectId }, tx);
        if (!locked) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
        const reconciled = reconcileWithLockedRow(locked);
        if ((credential?.type ?? locked.credentialType) === AgentVaultCredentialType.GitHubApp) {
          const [storedHeaders, storedSubstitutions] = await Promise.all([
            customHeaders === undefined
              ? agentVaultServiceCustomHeaderDAL.findByServiceIds([locked.id], tx)
              : customHeaders,
            substitutions === undefined
              ? agentVaultServiceSubstitutionDAL.findByServiceIds([locked.id], tx)
              : substitutions
          ]);
          assertGitHubServiceDestination(reconciled.hostPattern ?? locked.hostPattern, {
            hook: Boolean(hook === undefined ? locked.hookId : hook),
            customHeaders: Boolean(storedHeaders?.length),
            substitutions: Boolean(storedSubstitutions?.length)
          });
        }
        const tlsCaChanged = reconciled.serviceConfig
          ? describeNativeTlsCaChange(locked.config, reconciled.serviceConfig)
          : undefined;

        // Only when the pattern actually changes, against the siblings read under the lock.
        if (reconciled.hostPattern && reconciled.hostPattern !== locked.hostPattern) {
          await checkHostPatternConflicts(
            { accessBundles: bundles, hostPattern: reconciled.hostPattern, excludeServiceId: service.id },
            tx
          );
        }

        const serviceHook = hook === undefined ? undefined : await $serviceHookColumns(hook, rest.projectId, tx);
        let hookChange:
          | { previous: TAgentVaultServiceHookView | null; current: TAgentVaultServiceHookView | null }
          | undefined;
        if (serviceHook && (serviceHook.hook ? isServiceHookChange(serviceHook.hook, locked) : locked.hookId)) {
          const previous = locked.hookId ? serviceHookView(locked, await loadHookNames([locked], tx)) : null;
          hookChange = { previous, current: serviceHook.hook };
        }

        if (credential || customHeaders) {
          const effectiveCustomHeaders =
            customHeaders ??
            (await agentVaultServiceCustomHeaderDAL.findByServiceIds([service.id], tx)).map((row) => ({
              name: row.name
            }));
          assertCustomHeadersDoNotShadowCredential(reconciled.credentialConfig, effectiveCustomHeaders);
        }

        const hasColumnUpdate =
          name !== undefined ||
          description !== undefined ||
          reconciled.hostPattern !== undefined ||
          reconciled.serviceConfig !== undefined ||
          allowedMethods !== undefined ||
          allowedPathPrefixes !== undefined ||
          allowedTools !== undefined ||
          responseMasking !== undefined ||
          Object.keys(reconciled.credentialUpdate).length > 0 ||
          serviceHook !== undefined;

        const updatedService = hasColumnUpdate
          ? await agentVaultServiceDAL.updateById(
              service.id,
              {
                name,
                hostPattern: reconciled.hostPattern,
                ...(reconciled.serviceConfig === undefined ? {} : { config: reconciled.serviceConfig }),
                ...(description === undefined ? {} : { description }),
                // `null` clears the restriction, `undefined` leaves the column alone.
                ...(allowedMethods === undefined ? {} : { allowedMethods }),
                ...(allowedPathPrefixes === undefined ? {} : { allowedPathPrefixes }),
                ...(allowedTools === undefined ? {} : { allowedTools }),
                ...(responseMasking === undefined ? {} : { responseMasking }),
                ...reconciled.credentialUpdate,
                ...(credential && (credential.type === AgentVaultCredentialType.GitHubApp || locked.githubConnectionId)
                  ? {
                      githubConnectionId:
                        credential.type === AgentVaultCredentialType.GitHubApp ? credential.connectionId : null
                    }
                  : {}),
                ...serviceHook?.columns
              },
              tx
            )
          : locked;

        // A saved value goes only when it no longer applies: a new credential type drops every one, and a field the
        // admin takes back drops that field's. A field members still provide keeps what they saved. The update above
        // wrote the service row, which is what a personal values save waits on.
        let personalValuesCleared = false;
        const toClear = personalValuesToClearOf({
          credentialTypeChanged,
          memberFieldsChanged,
          nextMemberFields,
          oauthMembersRebound
        });
        if (toClear === "all") {
          const deleted = await agentVaultPersonalValueDAL.delete({ serviceId: service.id }, tx);
          personalValuesCleared = deleted.length > 0;
        } else if (toClear === "fields-taken-back") {
          const deletedCount = await agentVaultPersonalValueDAL.deleteForServiceExceptFields(
            { serviceId: service.id, keepFields: nextMemberFields! },
            tx
          );
          personalValuesCleared = deletedCount > 0;
        }

        // Outside the lock, two concurrent PATCHes both pass the ownership check and the loser's writes no-op.
        const applyDiff = async <TRow extends { id: string; encryptedValue?: Buffer | null }, TColumns>(
          dal: {
            findByServiceIds: (ids: string[], tx?: Knex) => Promise<TRow[]>;
            insertMany: (rows: never[], tx?: Knex) => Promise<TRow[]>;
            updateById: (id: string, columns: never, tx?: Knex) => Promise<TRow>;
            delete: (filter: never, tx?: Knex) => Promise<TRow[]>;
          },
          incoming: TTransformationWrite<TColumns>[] | undefined,
          naturalKeyOfRow: (row: TRow) => string,
          subject: string
        ): Promise<TRow[]> => {
          const existing = await dal.findByServiceIds([service.id], tx);
          if (!incoming) return existing;

          const plan = planTransformationDiff({ existing, incoming, naturalKeyOfRow, subject });

          // Sequential: these share the transaction's single connection, and the schema caps the list at 20.
          // eslint-disable-next-line no-restricted-syntax
          for (const update of plan.updates) {
            // eslint-disable-next-line no-await-in-loop
            await dal.updateById(update.id, update.columns as never, tx);
          }
          if (plan.deleteIds.length) await dal.delete({ $in: { id: plan.deleteIds } } as never, tx);

          const created = plan.creates.length
            ? await dal.insertMany(plan.creates.map((row) => ({ ...row, serviceId: service.id })) as never[], tx)
            : [];

          const updatedById = new Map(plan.updates.map((update) => [update.id, update.columns]));
          const survivors = existing
            .filter((row) => !plan.deleteIds.includes(row.id))
            .map((row) => ({ ...row, ...(updatedById.get(row.id) ?? {}) }) as TRow);

          return [...survivors, ...created].sort(
            (a, b) => (a as unknown as { position: number }).position - (b as unknown as { position: number }).position
          );
        };

        const updatedCustomHeaders = await applyDiff(
          agentVaultServiceCustomHeaderDAL,
          customHeaderWrites,
          (row) => row.name.toLowerCase(),
          "custom header"
        );
        const updatedSubstitutions = await applyDiff(
          agentVaultServiceSubstitutionDAL,
          substitutionWrites,
          (row) => row.placeholder,
          "substitution"
        );

        // Every value this save sealed has its rows rebuilt from what it sealed: the whole secret when it was
        // rewritten, since a kept half is sealed again with it. A row's position is its index in the list just
        // written, which is how a value finds its row, and a row dropped from the list takes its references
        // with it through the foreign key.
        const rewrittenCustomHeaders = updatedCustomHeaders.flatMap((row) => {
          const storedValue = storedCustomHeaderValues[row.position];
          return storedValue === undefined ? [] : [{ id: row.id, storedValue }];
        });
        const rewrittenSubstitutions = updatedSubstitutions.flatMap((row) => {
          const storedValue = storedSubstitutionValues[row.position];
          return storedValue === undefined ? [] : [{ id: row.id, storedValue }];
        });

        if (writtenSecret !== undefined) {
          await agentVaultServiceVariableReferenceDAL.delete(
            {
              serviceId: service.id,
              $in: {
                field: [
                  AgentVaultVariableReferenceField.CredentialValue,
                  AgentVaultVariableReferenceField.CredentialUsername
                ]
              }
            },
            tx
          );
        }
        if (rewrittenCustomHeaders.length) {
          await agentVaultServiceVariableReferenceDAL.delete(
            { $in: { customHeaderId: rewrittenCustomHeaders.map((row) => row.id) } },
            tx
          );
        }
        if (rewrittenSubstitutions.length) {
          await agentVaultServiceVariableReferenceDAL.delete(
            { $in: { substitutionId: rewrittenSubstitutions.map((row) => row.id) } },
            tx
          );
        }
        const referenceRows = [
          ...(writtenSecret === undefined ? [] : credentialReferenceRowsOf(service.id, writtenSecret, variableIds)),
          ...(oauthVariable ? [oauthVariableReferenceRow(service.id, oauthVariable.id)] : []),
          ...rewrittenCustomHeaders.flatMap(({ id, storedValue }) =>
            referenceRowsOf(
              service.id,
              { field: AgentVaultVariableReferenceField.CustomHeader, customHeaderId: id },
              storedValue,
              variableIds
            )
          ),
          ...rewrittenSubstitutions.flatMap(({ id, storedValue }) =>
            referenceRowsOf(
              service.id,
              { field: AgentVaultVariableReferenceField.Substitution, substitutionId: id },
              storedValue,
              variableIds
            )
          )
        ];
        await insertReferenceRows(rest.projectId, referenceRows, tx);
        const variableReferences = await agentVaultServiceVariableReferenceDAL.findByServiceIds([service.id], tx);
        const revokedGitHubSessions =
          locked.credentialType === AgentVaultCredentialType.GitHubApp
            ? await deps.agentVaultGitHubService.revokeForServiceChange(updatedService, tx)
            : [];

        return {
          updatedService,
          revokedGitHubSessions,
          updatedCustomHeaders,
          updatedSubstitutions,
          variableReferences,
          personalValuesCleared,
          tlsCaChanged,
          hookChange
        };
      });

    let result;
    try {
      result = await write();
    } catch (err) {
      await oauth?.claim.restore();
      if (isUniqueViolation(err)) {
        throw serviceNameTaken(name ?? service.name);
      }
      if (
        hasPostgresConstraintViolation(
          err,
          DatabaseErrorCode.ForeignKeyViolation,
          VARIABLE_REFERENCE_VARIABLE_FOREIGN_KEY
        )
      ) {
        throw new BadRequestError({ message: VARIABLE_DELETED_DURING_SAVE_MESSAGE });
      }
      if (hasPostgresErrorCode(err, DatabaseErrorCode.ForeignKeyViolation)) {
        throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
      }
      throw err;
    }

    await Promise.all(
      result.revokedGitHubSessions.map((id) => deps.agentVaultGitHubService.revokeSessionCredential(id))
    );
    return {
      service: {
        ...projectService(
          result.updatedService as TAgentVaultCatalogService,
          result.updatedCustomHeaders,
          result.updatedSubstitutions,
          result.variableReferences,
          await loadOauthVariables(rest.projectId, [result.updatedService])
        ),
        ...(serviceVisibilityOf(permission).canReadHooks
          ? {
              hook: serviceHookView(
                result.updatedService,
                await loadHookNames([result.updatedService as TAgentVaultCatalogService])
              )
            }
          : {}),
        accessBundles: await bundlesOf()
      },
      update: {
        hostPattern: requestedHostPattern,
        serverUrl,
        transport,
        host,
        port,
        nativePort,
        database,
        tlsEnabled: tls?.enabled,
        tlsVerify: tls?.verify,
        tlsCaChanged: result.tlsCaChanged,
        allowedMethods,
        allowedPathPrefixes,
        allowedTools,
        responseMasking,
        customHeaders,
        substitutions,
        hookChange: result.hookChange
      },
      credentialReplaced,
      personalValuesCleared: result.personalValuesCleared
    };
  };

  // Unaudited: it changes nothing, and the save that follows is audited.
  const listMcpTools = async ({
    serviceId,
    serverUrl,
    transport,
    credential,
    customHeaders,
    ...rest
  }: TListMcpToolsDTO) => {
    const permission = await requireServiceWrite(rest);
    assertOauthConnectedByUser(rest.ctx, credential);
    if (credential) assertCredentialTypeSupported(getAgentVaultServiceType(AgentVaultServiceType.Mcp), credential.type);

    const service = serviceId
      ? await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId: rest.projectId })
      : undefined;
    if (serviceId && !service) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
    if (service && service.type !== AgentVaultServiceType.Mcp) {
      throw new BadRequestError({ message: `The service '${service.name}' isn't an MCP service, so it has no tools.` });
    }

    const { decryptor } = await getProjectCipher(rest.projectId);
    // Only an inline service's values are ever deleted, and this reads a project's services.
    const openValue = (sealed: Buffer | null | undefined) => {
      if (!sealed) throw new BadRequestError({ message: "Save the service's values again, then load the tools." });
      return (JSON.parse(decryptor({ cipherTextBlob: sealed }).toString("utf-8")) as { value: string }).value;
    };
    const withPrefix = (prefix: string | undefined, value: string) => (prefix ? `${prefix} ${value}` : value);
    const noAdminTokenError = () =>
      new BadRequestError({
        message: "Each member sets this service's token, so Infisical has no token to load its tools with."
      });

    // Typed values name variables by key and stored ones by id, so typed ones are stored first and every value is
    // filled in the way resolve fills it in.
    const { idOfKey } = await loadProjectVariables({ projectId: rest.projectId, permission }, [
      ...(credential ? credentialReferenceTexts(credential) : []),
      ...(customHeaders ?? []).flatMap((header) =>
        header.value === undefined ? [] : [{ label: `The custom header '${header.name}'`, text: header.value }]
      )
    ]);
    const store = (text: string) => toStoredVariableReferences(text, idOfKey);

    // An OAuth token is issued by the provider, never typed, so like resolve this never expands one.
    let credentialHeader: { name: string; prefix?: string; value: string; isTyped: boolean };
    // Set when the token is the service's saved OAuth token, which can be refreshed if the server refuses it.
    let refreshSavedToken: ((rejectedTokenHash: string) => Promise<string>) | undefined;
    // Set when an OAuth variable's token is refreshed with no saved service pinning it, which a refusal may blame even
    // for a request unlike the saved service.
    let refreshesVariableOnly = false;
    const credentialType = credential?.type ?? (service?.credentialType as AgentVaultCredentialType | undefined);
    if (credentialType === AgentVaultCredentialType.OAuth) {
      const sentOauth = credential?.type === AgentVaultCredentialType.OAuth ? credential : undefined;
      const memberSignIn = sentOauth
        ? Boolean(memberFieldsOf(sentOauth)) ||
          (!sentOauth.authorizationId && !sentOauth.variable && Boolean(service && isMemberProvidedOauth(service)))
        : Boolean(service && isMemberProvidedOauth(service));
      if (memberSignIn) {
        throw new BadRequestError({
          message: "Each member signs in to this service, so Infisical has no connection to load its tools with."
        });
      }
      let oauthVariableId: string | null = null;
      if (sentOauth?.variable) {
        oauthVariableId = (
          await findOauthVariableForCredential({ projectId: rest.projectId, permission }, sentOauth.variable)
        ).id;
      } else if (!sentOauth?.authorizationId && service && isVariableOauth(service)) {
        oauthVariableId = oauthVariableIdOf(service);
      }
      let accessToken: string;
      if (oauthVariableId) {
        const [variable] = await agentVaultVariableDAL.findOauthForResolve({
          variableIds: [oauthVariableId],
          projectId: rest.projectId
        });
        const connection = variable && (variable.oauthConfig as TAgentVaultOauthVariableConfig).connection;
        if (!variable?.encryptedValue || !connection) {
          throw new BadRequestError({
            message: `The OAuth variable${variable ? ` '${variable.key}'` : ""} isn't connected. Authorize it on the Variables page, then load the tools.`
          });
        }
        const storedServerUrl = service ? getServiceServerUrl(service.config) : null;
        const variableIdToRefresh = oauthVariableId;
        const variableKey = variable.key;
        // Through the saved service when the request sends the token where it points, so the refresh is pinned to it.
        // Otherwise the token goes only to the URL typed here, so the variable is refreshed on its own.
        const savedService =
          service && oauthVariableIdOf(service) === oauthVariableId && serverUrl === storedServerUrl ? service : null;
        const refreshToken = async (rejectedTokenHash?: string) => {
          const refreshed = savedService
            ? await agentVaultOauthService.refreshServiceToken({
                serviceId: savedService.id,
                projectId: rest.projectId,
                variableId: variableIdToRefresh,
                expiresWithinSeconds: 60,
                rejectedTokenHash,
                destination: { hostPattern: savedService.hostPattern ?? null, serverUrl: storedServerUrl }
              })
            : await agentVaultOauthService.refreshVariableToken({
                variableId: variableIdToRefresh,
                projectId: rest.projectId,
                expiresWithinSeconds: 60,
                rejectedTokenHash
              });
          if (refreshed.status === AgentVaultOauthStatus.NeedsReauthorization) {
            throw new BadRequestError({
              message: `The sign-in stored in the OAuth variable '${variableKey}' is no longer accepted. Authorize it again on the Variables page, then load the tools again.`
            });
          }
          return refreshed.credential.value;
        };
        accessToken = await refreshToken();
        refreshSavedToken = refreshToken;
        refreshesVariableOnly = !savedService;
      } else if (sentOauth?.authorizationId) {
        accessToken = await agentVaultOauthService.readAuthorizationAccessToken({
          authorizationId: sentOauth.authorizationId,
          projectId: rest.projectId,
          serviceId: service?.id,
          ctx: rest.ctx,
          serverUrl
        });
      } else if (sentOauth?.accessToken) {
        // Tokens the caller holds go only to the URL typed here, and a refusal is theirs to fix.
        accessToken = sentOauth.accessToken;
      } else {
        if (service?.credentialType !== AgentVaultCredentialType.OAuth) {
          throw new BadRequestError({ message: "Authorize the service, then load the tools." });
        }
        if (isServiceOauthNotConnected(service)) {
          throw new BadRequestError({
            message: "This service isn't signed in to OAuth yet. Sign it in, then load the tools."
          });
        }
        const storedServerUrl = getServiceServerUrl(service.config);
        // The stored tokens only ever go to the server they were authorized for.
        if (serverUrl !== storedServerUrl)
          throw new BadRequestError({ message: OAUTH_SERVER_URL_NEEDS_AUTHORIZATION_MESSAGE });
        const savedService = service!;
        const refreshToken = async (rejectedTokenHash?: string) => {
          const refreshed = await agentVaultOauthService.refreshServiceToken({
            serviceId: savedService.id,
            projectId: rest.projectId,
            expiresWithinSeconds: 60,
            rejectedTokenHash,
            destination: { hostPattern: savedService.hostPattern ?? null, serverUrl: storedServerUrl }
          });
          if (refreshed.status === AgentVaultOauthStatus.NeedsReauthorization) {
            throw new BadRequestError({
              message:
                "This service's sign-in is no longer accepted. Reauthorize the service, then load the tools again."
            });
          }
          return refreshed.credential.value;
        };
        accessToken = await refreshToken();
        refreshSavedToken = refreshToken;
      }
      credentialHeader = {
        name: AGENT_VAULT_OAUTH_HEADER_NAME,
        prefix: AGENT_VAULT_OAUTH_HEADER_PREFIX,
        value: accessToken,
        isTyped: false
      };
    } else if (credentialType === AgentVaultCredentialType.Bearer) {
      const stored = service?.credentialType === AgentVaultCredentialType.Bearer ? service : undefined;
      let write: TCredentialWrite;
      if (!credential)
        write = {
          config: stored!.credentialConfig as TAgentVaultCredentialConfig,
          secret: undefined,
          memberProvidedFields: stored!.memberProvidedFields as TAgentVaultMemberProvidedField[] | null
        };
      else if (service) write = mergeCredential(storeCredentialReferences(credential, store), service, null);
      else write = splitCredential(storeCredentialReferences(credential, store));
      if (write.memberProvidedFields?.length) throw noAdminTokenError();

      const config = write.config as Extract<TAgentVaultCredentialConfig, { type: AgentVaultCredentialType.Bearer }>;
      const value =
        write.secret?.value ?? (stored?.encryptedCredential ? openValue(stored.encryptedCredential) : undefined);
      if (value === undefined) throw noAdminTokenError();
      credentialHeader = { name: config.headerName, prefix: config.headerPrefix, value, isTyped: true };
    } else {
      throw new BadRequestError({ message: "Add the service's credential, then load the tools." });
    }

    const storedCustomHeaders = service ? await agentVaultServiceCustomHeaderDAL.findByServiceIds([service.id]) : [];
    // Matched the way a save matches them, so the tools load with exactly the headers that save would store.
    const matchedHeaders = customHeaders
      ? matchTransformationRows({
          existing: storedCustomHeaders,
          incoming: customHeaders.map((header) => ({ id: header.id, naturalKey: header.name.toLowerCase() })),
          naturalKeyOfRow: (row) => row.name.toLowerCase(),
          subject: "custom header"
        })
      : storedCustomHeaders;
    const headerSource: (TAgentVaultCustomHeaderUpdate | TAgentVaultServiceCustomHeaders)[] =
      customHeaders ?? storedCustomHeaders;
    const headerTexts = headerSource.map((header, index) => {
      if ("value" in header && header.value !== undefined)
        return { name: header.name, prefix: header.prefix, text: store(header.value) };
      const match = matchedHeaders[index];
      if (!match) {
        throw new BadRequestError({
          message: `Enter a value for the custom header '${header.name}', then load the tools.`
        });
      }
      return { name: header.name, prefix: header.prefix, text: openValue(match.encryptedValue) };
    });
    assertCustomHeadersDoNotShadowCredential({ type: credentialType, headerName: credentialHeader.name }, headerTexts);
    // A rejection only blames the saved token when nothing else in the request differs from what is saved: a wrong
    // typed header must not refresh the token, or mark the saved service as needing reauthorization.
    const isSavedConnection =
      service !== undefined &&
      transport === (service.config as TAgentVaultServiceConfig | null)?.transport &&
      (!customHeaders ||
        (customHeaders.length === storedCustomHeaders.length &&
          customHeaders.every((header, index) => {
            const match = matchedHeaders[index];
            return (
              header.value === undefined &&
              match !== undefined &&
              header.name.toLowerCase() === match.name.toLowerCase() &&
              (header.prefix ?? "") === match.prefix
            );
          })));

    const texts = [
      ...(credentialHeader.isTyped ? [credentialHeader.value] : []),
      ...headerTexts.map((header) => header.text)
    ];
    const variableIds = [...new Set(texts.flatMap(findStoredVariableIds))];
    const variableValues = new Map(
      (await agentVaultVariableDAL.findValuesForResolve({ variableIds, projectId: rest.projectId, owner: null })).map(
        (row) => [row.id, openValue(row.encryptedValue)]
      )
    );
    const expand = (text: string) => expandStoredVariableReferences(text, (id) => variableValues.get(id));

    const headerValues = headerTexts.map((header) => ({ ...header, value: expand(header.text) }));
    const credentialValue = credentialHeader.isTyped ? expand(credentialHeader.value) : credentialHeader.value;
    const listWith = (token: string) =>
      listMcpServerTools({
        serverUrl,
        transport,
        headers: {
          ...Object.fromEntries(headerValues.map((header) => [header.name, withPrefix(header.prefix, header.value)])),
          [credentialHeader.name]: withPrefix(credentialHeader.prefix, token)
        },
        secrets: [token, ...headerValues.map((header) => header.value)]
      });
    try {
      return { tools: await listWith(credentialValue) };
    } catch (err) {
      // A saved token can be refused before it expires (revoked, or no expiry from the provider), so it is refreshed
      // once, as the proxy does, before the admin is asked to reauthorize.
      // With no custom header, nothing but the variable's token can have been refused, whatever else differs.
      const blamesToken = isSavedConnection || (refreshesVariableOnly && !headerValues.length);
      if (!(err instanceof McpListError && err.isCredentialRejected) || !refreshSavedToken || !blamesToken) throw err;
      const refreshedToken = await refreshSavedToken(hashAccessToken(credentialValue));
      if (refreshedToken === credentialValue) throw err;
      return { tools: await listWith(refreshedToken) };
    }
  };

  // Deleting a service takes its links, its members' values and its child rows with it, through the cascade. Its grants
  // have no foreign key, so they are deleted with it, under the service's row lock that granting it takes.
  const deleteService = async ({ serviceId, ...rest }: TDeleteServiceDTO) => {
    await requireServiceWrite(rest);

    const service = await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId: rest.projectId });
    if (!service) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });

    // Read before the delete, since CASCADE takes these rows with the service.
    const [{ customHeaders, substitutions, variableReferences, oauthVariables }, bundlesByService] = await Promise.all([
      loadTransformations([service]),
      agentVaultServiceDAL.findBundlesForServices([service.id], null)
    ]);
    const { deleted, revoked } = await agentVaultServiceDAL.transaction(async (tx) => {
      const locked = await agentVaultServiceDAL.lockByIdInProject({ id: service.id, projectId: rest.projectId }, tx);
      if (!locked) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
      await membershipDAL.delete(agentVaultGrantScope(rest.projectId, ResourceType.AgentVaultService, service.id), tx);
      const revokedSessions =
        locked.credentialType === AgentVaultCredentialType.GitHubApp
          ? await deps.agentVaultGitHubService.revokeForRemovedService(service.id, tx)
          : [];
      return { deleted: await agentVaultServiceDAL.deleteById(service.id, tx), revoked: revokedSessions };
    });
    await Promise.all(revoked.map((id) => deps.agentVaultGitHubService.revokeSessionCredential(id)));
    return {
      service: {
        ...projectService(
          deleted as TAgentVaultCatalogService,
          customHeaders,
          substitutions,
          variableReferences,
          oauthVariables
        ),
        accessBundles: bundlesByService.get(service.id) ?? []
      }
    };
  };

  // The services the caller can see, each with the bundles they reach it through, whether they hold a grant on it, and
  // their own setup status. A member sees a service only while they hold a grant on it or a bundle that holds it.
  // personalValues describe the owner's values: the caller's, or the user a session on their behalf would be for.
  const $viewServices = async (
    {
      projectId,
      ctx,
      owner = ownerOrNullOf(ctx),
      isOnBehalfOf = false
    }: {
      projectId: string;
      ctx: TGetAccessBundleDTO["ctx"];
      owner?: ReturnType<typeof ownerOrNullOf>;
      isOnBehalfOf?: boolean;
    },
    services: TAgentVaultCatalogService[],
    // grantedIds marks the services the reader holds a grant on; a response without the reader's reach leaves it out.
    { reach, grantedIds }: { reach: TAgentVaultServiceReach; grantedIds?: string[] },
    visibility: ReturnType<typeof serviceVisibilityOf>
  ) => {
    const serviceIds = services.map((service) => service.id);
    const [transformations, bundlesByService, grantsByService, accessByService, statuses] = await Promise.all([
      loadTransformations(services, undefined, { withVariableReferences: visibility.canReadVariables }),
      agentVaultServiceDAL.findBundlesForServices(serviceIds, reach.accessBundleIds),
      visibility.canSeeGrants ? agentVaultServiceDAL.countGrantsForServices(projectId, serviceIds) : undefined,
      visibility.canSeeGrants ? agentVaultServiceDAL.countAccessForServices(projectId, serviceIds) : undefined,
      owner && serviceIds.length
        ? agentVaultPersonalValueService.findStatusesForOwner({
            projectId,
            owner,
            accessBundleIds: reach.accessBundleIds,
            grantedServiceIds: reach.grantedServiceIds,
            includeUnlinked: true,
            withVariableReferences: !isOnBehalfOf
          })
        : []
    ]);
    return services.map((service) => ({
      ...viewService(service, transformations, {
        ...visibility,
        status: statuses.find((entry) => entry.serviceId === service.id)
      }),
      accessBundles: bundlesByService.get(service.id) ?? [],
      ...(grantsByService && {
        directGrantCounts: grantsByService.get(service.id) ?? { users: 0, groups: 0, machineIdentities: 0 }
      }),
      ...(accessByService && {
        accessCounts: accessByService.get(service.id) ?? { users: 0, groups: 0, machineIdentities: 0 }
      }),
      ...(grantedIds && { isGranted: grantedIds.includes(service.id) })
    }));
  };

  const $readServicesAccess = async (dto: { projectId: string; ctx: TGetAccessBundleDTO["ctx"] }) => {
    const reachability = await accessBundlePermissionService.getGrantedAccessBundlePermission({
      actor: dto.ctx,
      projectId: dto.projectId
    });
    reachability.permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Read,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
    return { reachability, visibility: serviceVisibilityOf(reachability.permission) };
  };

  // The list a member sets up their personal values from, so it can be narrowed to what still needs them. Setup is
  // counted over the same reach the list is scoped to, the way the bundle list counts it. On a user's behalf it lists
  // the services a session for them could name, scoped like the bundle list's on-behalf-of mode and set up with the
  // user's personal values. `granted` keeps to what the caller holds a grant on, the service or a bundle with it, so an
  // admin sees what they were given rather than everything they reach.
  const listServices = async ({ projectId, ctx, requiresSetup, granted, onBehalfOf, ...page }: TListServicesDTO) => {
    const { reachability, visibility } = await $readServicesAccess({ projectId, ctx });
    const { reach: scopeReach, owner } = onBehalfOf
      ? await $onBehalfOfListScope({ projectId, ctx, onBehalfOf, callerReach: reachability })
      : {
          reach: granted ? heldReachOf(reachability) : reachability,
          owner: ownerOrNullOf(ctx)
        };
    let serviceIds = await serviceIdsReachedThrough(agentVaultServiceDAL, scopeReach);
    let excludeServiceIds: string[] = [];

    if (requiresSetup !== undefined) {
      const statuses = owner
        ? await agentVaultPersonalValueService.findStatusesForOwner({
            projectId,
            owner,
            accessBundleIds: scopeReach.accessBundleIds,
            grantedServiceIds: scopeReach.grantedServiceIds,
            includeUnlinked: true,
            withVariableReferences: false
          })
        : [];
      const pendingIds = [
        ...new Set(statuses.filter((status) => !status.isConfigured).map((status) => status.serviceId))
      ];
      if (requiresSetup) serviceIds = serviceIds ? serviceIds.filter((id) => pendingIds.includes(id)) : pendingIds;
      else excludeServiceIds = pendingIds;
    }

    const { services, totalCount } = await agentVaultServiceDAL.findForList({
      projectId,
      serviceIds,
      excludeServiceIds,
      ...page
    });
    const views = await $viewServices(
      { projectId, ctx, owner, isOnBehalfOf: Boolean(onBehalfOf) },
      services,
      onBehalfOf
        ? { reach: scopeReach, grantedIds: scopeReach.grantedServiceIds ?? [] }
        : { reach: reachability, grantedIds: reachability.heldServiceIds },
      visibility
    );
    return {
      // Another user's values say only what is set: the variables they use and the user's OAuth connection are theirs.
      services: onBehalfOf
        ? views.map((view) => ({
            ...view,
            personalValues: view.personalValues && {
              isConfigured: view.personalValues.isConfigured,
              fields: view.personalValues.fields.map(({ field, isSet, updatedAt }) => ({ field, isSet, updatedAt }))
            }
          }))
        : views,
      totalCount
    };
  };

  const getService = async ({ projectId, ctx, serviceId }: TServiceByIdDTO) => {
    const { reachability, visibility } = await $readServicesAccess({ projectId, ctx });
    const service = await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId });
    const [view] = service
      ? await $viewServices(
          { projectId, ctx },
          [service],
          { reach: reachability, grantedIds: reachability.heldServiceIds },
          visibility
        )
      : [];
    // A service the caller is granted neither directly nor through a bundle reads like one that doesn't exist.
    if (!view || (reachability.accessBundleIds && !view.accessBundles.length && !view.isGranted)) {
      throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
    }
    return { service: view };
  };

  // All or nothing: one service that's missing or conflicts stops the rest. Services already in the bundle are skipped.
  const addServicesToBundle = async ({ accessBundleId, serviceIds, ...rest }: TAddBundleServicesDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
    const requestedIds = [...new Set(serviceIds.map((id) => id.toLowerCase()))];

    const add = () =>
      agentVaultServiceDAL.transaction(async (tx) => {
        await lockServiceNames(rest.projectId, tx);
        const locked = await agentVaultAccessBundleDAL.lockByIdInProject(
          { id: bundle.id, projectId: rest.projectId },
          tx
        );
        if (!locked) throw new NotFoundError({ message: `Access bundle with ID '${accessBundleId}' not found` });

        // Locked in ID order, so two requests naming the same services can't each hold one the other needs.
        const lockedById = new Map<string, TAgentVaultCatalogService>();
        for (const id of [...requestedIds].sort()) {
          // eslint-disable-next-line no-await-in-loop
          const service = await agentVaultServiceDAL.lockByIdInProject({ id, projectId: rest.projectId }, tx);
          if (!service) throw new NotFoundError({ message: `Service with ID '${id}' not found` });
          lockedById.set(id, service);
        }

        const added: TAgentVaultCatalogService[] = [];
        const skipped: { id: string; name: string }[] = [];
        for (const id of requestedIds) {
          const service = lockedById.get(id) as TAgentVaultCatalogService;
          // eslint-disable-next-line no-await-in-loop
          if (await agentVaultServiceDAL.findLink({ accessBundleId: bundle.id, serviceId: service.id }, tx)) {
            skipped.push({ id: service.id, name: service.name });
            // eslint-disable-next-line no-continue
            continue;
          }
          // Each link goes in before the next check, so two picked services for the same host conflict with each other.
          // eslint-disable-next-line no-await-in-loop
          await checkHostPatternConflicts(
            {
              accessBundles: [bundle],
              hostPattern: service.hostPattern ?? null,
              excludeServiceId: service.id,
              addingName: requestedIds.length > 1 ? service.name : undefined
            },
            tx
          );
          // eslint-disable-next-line no-await-in-loop
          await agentVaultServiceDAL.insertLinks([{ accessBundleId: bundle.id, serviceId: service.id }], tx);
          added.push(service);
        }
        return { added, skipped };
      });

    let result: Awaited<ReturnType<typeof add>>;
    try {
      result = await add();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError({
          message: "One of these services was added to this access bundle at the same time. Try again."
        });
      }
      throw err;
    }
    const services = result.added.length
      ? await $viewServices(rest, result.added, { reach: EVERY_SERVICE }, serviceVisibilityOf(permission))
      : [];
    return { services, skipped: result.skipped, accessBundle: { id: bundle.id, name: bundle.name } };
  };

  // The service stays in the project. Whoever reached it only through this bundle loses what they saved for it.
  const removeServiceFromBundle = async ({ accessBundleId, serviceId, ...rest }: TBundleServiceDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    // Bundle, then service, the order every path takes them, and the service row is what a personal values save holds,
    // so a save in flight either commits first and is cleared below, or waits and then finds the link gone.
    const { service, revoked } = await agentVaultServiceDAL.transaction(async (tx) => {
      await lockServiceNames(rest.projectId, tx);
      const locked = await agentVaultAccessBundleDAL.lockByIdInProject(
        { id: bundle.id, projectId: rest.projectId },
        tx
      );
      if (!locked) throw new NotFoundError({ message: `Access bundle with ID '${accessBundleId}' not found` });
      const row = await agentVaultServiceDAL.lockByIdInProject({ id: serviceId, projectId: rest.projectId }, tx);
      const removed = row
        ? await agentVaultServiceDAL.deleteLink({ accessBundleId: bundle.id, serviceId: row.id }, tx)
        : 0;
      if (!row || !removed) {
        throw new NotFoundError({
          message: `Service with ID '${serviceId}' is not in the access bundle '${bundle.name}'`
        });
      }
      await agentVaultServiceDAL.clearLegacyAccessBundle({ accessBundleId: bundle.id, serviceId: row.id }, tx);
      await clearPersonalValuesAfterRevoke(
        { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
        { projectId: rest.projectId, serviceIds: [row.id], everyActor: true },
        tx
      );
      const revokedSessions =
        row.credentialType === AgentVaultCredentialType.GitHubApp
          ? await deps.agentVaultGitHubService.revokeForRemovedService(serviceId, tx, bundle.id)
          : [];
      return { service: row, revoked: revokedSessions };
    });
    await Promise.all(revoked.map((id) => deps.agentVaultGitHubService.revokeSessionCredential(id)));

    const [view] = await $viewServices(rest, [service], { reach: EVERY_SERVICE }, serviceVisibilityOf(permission));
    return { service: view, accessBundle: { id: bundle.id, name: bundle.name } };
  };

  const listMembers = async ({ accessBundleId, actorType, search, limit, offset, ...rest }: TListMembersDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
    return agentVaultAccessBundleDAL.findMembers({
      projectId: rest.projectId,
      orgId: rest.ctx.org.id,
      resourceType: ResourceType.AgentVaultAccessBundle,
      resourceId: bundle.id,
      actorType,
      search,
      limit,
      offset
    });
  };

  // The candidates for a grant are the product's own members, since addMembers refuses anyone else, minus
  // whoever already holds this bundle. A member reaching it only through a granted group stays a
  // candidate: an individual grant is a different thing, and it outlives the group membership.
  const listAvailableMembers = async ({
    accessBundleId,
    actorType,
    search,
    limit,
    offset,
    ...rest
  }: TListMembersDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
    return agentVaultMemberDAL.findProductMembers({
      projectId: rest.projectId,
      orgId: rest.ctx.org.id,
      actorTypes: actorType ? [actorType] : AGENT_VAULT_GRANTEE_ACTOR_TYPES,
      search,
      limit,
      offset,
      excludeGrantOn: { resourceType: ResourceType.AgentVaultAccessBundle, resourceId: bundle.id }
    });
  };

  const addMembers = async ({ accessBundleId, userIds, groupIds, machineIdentityIds, ...rest }: TAddMembersDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    const outcome = await addGrants({
      ...bundleGrantTarget(rest.projectId, bundle.id, accessBundleId),
      orgId: rest.ctx.org.id,
      actorIds: { userIds, groupIds, machineIdentityIds }
    });
    return { ...outcome, accessBundleName: bundle.name };
  };

  const revokeMembers = async ({
    accessBundleId,
    userIds,
    groupIds,
    machineIdentityIds,
    ...rest
  }: TRevokeMembersDTO) => {
    const { bundle, permission } = await resolveReachableBundle({ ...rest, accessBundleId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    let revokedGitHubSessions: string[] = [];
    const outcome = await revokeGrants({
      ...bundleGrantTarget(rest.projectId, bundle.id, accessBundleId),
      actorIds: { userIds, groupIds, machineIdentityIds },
      afterRevoke: async (rows, tx) => {
        revokedGitHubSessions = await deps.agentVaultGitHubService.revokeForGrants(
          rows.map(({ id }) => id),
          tx
        );
        await clearPersonalValuesAfterRevoke(
          { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
          { projectId: rest.projectId, accessBundleId: bundle.id, ...revokedActorIdsOf(rows) },
          tx
        );
      }
    });
    await Promise.all(revokedGitHubSessions.map((id) => deps.agentVaultGitHubService.revokeSessionCredential(id)));
    return { ...outcome, accessBundleName: bundle.name };
  };

  return {
    describeGitHubInstallation: async ({
      projectId,
      ctx,
      connectionId
    }: Pick<TGetAccessBundleDTO, "ctx" | "projectId"> & { connectionId: string }) => {
      await requireServiceWrite({ projectId, ctx });
      return deps.agentVaultGitHubService.describeInstallation(connectionId, projectId, ctx);
    },
    listAccessBundles,
    getAccessBundleById,
    createAccessBundle,
    updateAccessBundle,
    deleteAccessBundle,
    listServices,
    getService,
    createService,
    updateService,
    listMcpTools,
    deleteService,
    addServicesToBundle,
    removeServiceFromBundle,
    listMembers,
    listAvailableMembers,
    addMembers,
    revokeMembers
  };
};
