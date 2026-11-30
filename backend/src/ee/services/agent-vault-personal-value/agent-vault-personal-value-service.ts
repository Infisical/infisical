import { Knex } from "knex";

import { TAgentVaultPersonalValueReferencesInsert } from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { hasPostgresConstraintViolation, hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { isOauthScopeNarrowed } from "@app/services/oauth-client/oauth-scope";

import { TAgentVaultProjectScoped } from "../agent-vault-access-bundle/agent-vault-access-bundle-types";
import { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import { TAgentVaultOauthServiceFactory } from "../agent-vault-oauth/agent-vault-oauth-service";
import {
  isMemberProvidedOauth,
  memberOauthSetupOf,
  oauthConnectionStatusOf
} from "../agent-vault-oauth/agent-vault-oauth-token-fns";
import { TAgentVaultOauthConfig } from "../agent-vault-oauth/agent-vault-oauth-types";
import { TAgentVaultVariableDALFactory } from "../agent-vault-variable/agent-vault-variable-dal";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultVariableReferenceField,
  TAgentVaultMemberProvidedField
} from "../agent-vault/agent-vault-enums";
import { ownerColumns, ownerOf, TAgentVaultOwner } from "../agent-vault/agent-vault-owner-fns";
import { getAgentVaultReachability, usableServiceIdsOf } from "../agent-vault/agent-vault-permission";
import { TAgentVaultReachDALFactory } from "../agent-vault/agent-vault-reach-dal";
import { getServiceServerUrl, serviceMoveOf } from "../agent-vault/agent-vault-service-type-fns";
import {
  findStoredVariableIds,
  findVariableKeys,
  toStoredVariableReferences,
  toVariableReference
} from "../agent-vault/agent-vault-variable-fns";
import {
  TAgentVaultPersonalValueDALFactory,
  TAgentVaultPersonalValueReferenceDALFactory,
  TAgentVaultPersonalValueReferenceWithKey,
  TAgentVaultPersonalValueServiceRow,
  TAgentVaultPersonalValueSummaryRow
} from "./agent-vault-personal-value-dal";
import { sameMemberProvidedFields } from "./agent-vault-personal-value-fns";
import {
  TConnectPersonalOauthDTO,
  TPersonalValuesByServiceDTO,
  TSetPersonalValuesDTO
} from "./agent-vault-personal-value-types";

type TAgentVaultPersonalValueServiceFactoryDep = {
  agentVaultPersonalValueDAL: TAgentVaultPersonalValueDALFactory;
  agentVaultPersonalValueReferenceDAL: TAgentVaultPersonalValueReferenceDALFactory;
  agentVaultVariableDAL: Pick<TAgentVaultVariableDALFactory, "findKeys" | "lockForReference">;
  agentVaultServiceDAL: Pick<
    TAgentVaultServiceDALFactory,
    "findByIdInProject" | "findBundlesForServices" | "lockForPersonalValues" | "findIdsInBundles"
  >;
  agentVaultOauthService: Pick<
    TAgentVaultOauthServiceFactory,
    "claimAuthorization" | "buildCredentialFromAuthorization"
  >;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;
  agentVaultReachDAL: Pick<
    TAgentVaultReachDALFactory,
    "findAccessBundleIds" | "findServiceIds" | "findSkillIds" | "findServiceIdsInAnyBundle"
  >;
  kmsDataKeyService: TKmsDataKeyService;
};

export type TAgentVaultPersonalValueServiceFactory = ReturnType<typeof agentVaultPersonalValueServiceFactory>;

// What an error calls each field, by the service's credential type. Never its value, which is secret.
const fieldName = (credentialType: string, field: TAgentVaultMemberProvidedField) => {
  if (field === AgentVaultVariableReferenceField.CredentialUsername) return "username";
  return credentialType === AgentVaultCredentialType.Basic ? "password" : "token";
};

type TPersonalValueCredentialType =
  | AgentVaultCredentialType.Bearer
  | AgentVaultCredentialType.Basic
  | AgentVaultCredentialType.OAuth;

const SERVICE_CHANGED_DURING_SAVE_MESSAGE =
  "An admin changed this service's credential while you were setting up your values. Reload the service and save again.";

const SERVICE_MOVED_DURING_SAVE_MESSAGE = {
  destination:
    "An admin changed where this service connects while you were setting up your values. Reload the service and save again.",
  tls: "An admin changed this service's TLS settings while you were setting up your values. Reload the service and save again."
};

const VARIABLE_DELETED_DURING_SAVE_MESSAGE =
  "A variable one of your values uses was deleted while it was being saved. Check its variable references and save again.";

const REFERENCE_VARIABLE_FOREIGN_KEY = "agent_vault_personal_value_refs_variable_foreign";

export const agentVaultPersonalValueServiceFactory = ({
  agentVaultPersonalValueDAL,
  agentVaultPersonalValueReferenceDAL,
  agentVaultVariableDAL,
  agentVaultServiceDAL,
  agentVaultOauthService,
  accessBundlePermissionService,
  agentVaultReachDAL,
  kmsDataKeyService
}: TAgentVaultPersonalValueServiceFactoryDep) => {
  const getProjectCipher = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  // Personal values are the caller's own, so what decides is whether they can use the service, not any permission.
  const resolveCaller = async ({ projectId, ctx }: TAgentVaultProjectScoped) => {
    const reachability = await getAgentVaultReachability(
      { accessBundlePermissionService, agentVaultReachDAL },
      { projectId, ctx }
    );
    return { ...reachability, owner: ownerOf(ctx) };
  };

  const projectService = (
    service: TAgentVaultPersonalValueServiceRow,
    values: TAgentVaultPersonalValueSummaryRow[],
    references: TAgentVaultPersonalValueReferenceWithKey[]
  ) => {
    const fields = (service.memberProvidedFields as TAgentVaultMemberProvidedField[]).map((field) => {
      const saved = values.find((value) => value.serviceId === service.serviceId && value.field === field);
      // An OAuth sign-in left to members is the `credential-value` field, and its status is on that field's row.
      const isOauthField =
        service.credentialType === AgentVaultCredentialType.OAuth &&
        field === AgentVaultVariableReferenceField.CredentialValue;
      const oauthConfig = isOauthField ? (saved?.oauthConfig as TAgentVaultOauthConfig | null | undefined) : null;
      return {
        field,
        // Resolve only uses an OAuth row that carries its connection, so one without it isn't set.
        isSet: Boolean(saved) && (!isOauthField || Boolean(oauthConfig)),
        updatedAt: saved?.updatedAt ?? null,
        variableReferences: saved
          ? references
              .filter((reference) => reference.personalValueId === saved.id)
              .map((reference) => ({ variableId: reference.variableId, key: reference.key }))
          : [],
        oauth: oauthConfig ? oauthConnectionStatusOf(oauthConfig) : null
      };
    });
    return {
      serviceId: service.serviceId,
      serviceName: service.serviceName,
      hostPattern: service.hostPattern,
      accessBundleId: service.accessBundleId,
      accessBundleName: service.accessBundleName,
      credentialType: service.credentialType as TPersonalValueCredentialType,
      // A connection whose login died refuses every session until the member connects again, so it needs setup too.
      isConfigured: fields.every(
        (field) => field.isSet && field.oauth?.status !== AgentVaultOauthStatus.NeedsReauthorization
      ),
      fields
    };
  };

  const loadServices = async (
    {
      withVariableReferences = true,
      ...args
    }: {
      projectId: string;
      owner: TAgentVaultOwner;
      accessBundleIds: string[] | null;
      serviceId?: string;
      includeUnlinked?: boolean;
      directServiceIds?: string[];
      withVariableReferences?: boolean;
    },
    tx?: Knex
  ) => {
    const services = await agentVaultPersonalValueDAL.findServicesNeedingValues(args, tx);
    const values = await agentVaultPersonalValueDAL.findForOwner(
      { serviceIds: services.map((service) => service.serviceId), owner: args.owner },
      tx
    );
    const references = withVariableReferences
      ? await agentVaultPersonalValueReferenceDAL.findByPersonalValueIds(
          values.map((value) => value.id),
          tx
        )
      : [];
    return services.map((service) => projectService(service, values, references));
  };

  /**
   * The caller's status for every service in these bundles that takes values from members. No permission check: the
   * access bundle service calls it for what it has already resolved the caller's reach to. Without variable references,
   * each field's list is empty. `includeUnlinked` adds the services no bundle holds, for a caller who reaches every
   * service (null `accessBundleIds`), and `directServiceIds` the services the caller uses directly.
   */
  const findStatusesForOwner = (args: {
    projectId: string;
    owner: TAgentVaultOwner;
    accessBundleIds: string[] | null;
    includeUnlinked?: boolean;
    directServiceIds?: string[];
    withVariableReferences?: boolean;
  }) => loadServices(args);

  const serviceNotFound = (serviceId: string) =>
    new NotFoundError({ message: `Service with ID '${serviceId}' not found` });

  // The service and whether the caller can use it, directly or through a bundle that holds it.
  const findServiceForCaller = async (dto: TPersonalValuesByServiceDTO) => {
    const caller = await resolveCaller(dto);
    const service = await agentVaultServiceDAL.findByIdInProject({ id: dto.serviceId, projectId: dto.projectId });
    if (!service) throw serviceNotFound(dto.serviceId);
    const usable = await usableServiceIdsOf({ agentVaultServiceDAL, agentVaultReachDAL }, caller, dto.projectId);
    return { ...caller, service, canUse: usable === null || usable.includes(service.id) };
  };

  // A service the caller can't use reads exactly like one that does not exist.
  const findReachableService = async (dto: TPersonalValuesByServiceDTO) => {
    const { canUse, ...found } = await findServiceForCaller(dto);
    if (!canUse) throw serviceNotFound(dto.serviceId);
    return found;
  };

  // Under the service lock, after the reach check: the caller's project memberships, so that leaving the project, which
  // deletes them before it clears what the caller saved, can't land between the check and the write and leave a value
  // behind.
  const lockMembership = async ({ projectId, owner }: { projectId: string; owner: TAgentVaultOwner }, tx: Knex) => {
    const memberships = await agentVaultPersonalValueDAL.lockProjectMembershipsForOwner({ projectId, owner }, tx);
    if (!memberships.length) {
      throw new NotFoundError({ message: "You are no longer a member of this Agent Vault project" });
    }
  };

  /**
   * A member's own sign-in for a service that leaves it to members, saved as their personal value for
   * `credential-value`: the sealed tokens in `encryptedValue` and the rest in `oauthConfig`. Claiming the authorization
   * is single use and only its creator can do it, so a link sent to someone else can't attach their account.
   */
  // Personal values come with the membership, which no OAuth scope narrows, and no scope grants Agent Vault access, so a
  // delegated token that carries scopes can't change them.
  const assertNotScopeNarrowed = (ctx: TActorContext) => {
    if (isOauthScopeNarrowed(ctx)) {
      throw new ForbiddenRequestError({
        message: "This token's OAuth scopes don't cover Agent Vault, so it can't change your personal values."
      });
    }
  };

  const connectOauth = async ({ authorizationId, credentialType, ...dto }: TConnectPersonalOauthDTO) => {
    assertNotScopeNarrowed(dto.ctx);
    const { owner, service } = await findReachableService(dto);
    if (credentialType && credentialType !== service.credentialType) {
      throw new ConflictError({ message: SERVICE_CHANGED_DURING_SAVE_MESSAGE });
    }
    if (!isMemberProvidedOauth(service)) {
      throw new BadRequestError({
        message: `The service '${service.name}' doesn't leave its OAuth sign-in to members, so there is no account of your own to connect.`
      });
    }
    if (dto.ctx.principal.type !== ActorType.USER) {
      throw new BadRequestError({
        message:
          "Only a user can connect an OAuth account, because it needs a browser sign-in. To use this service from a machine identity, start the session on behalf of a user who has connected their account."
      });
    }

    const claim = await agentVaultOauthService.claimAuthorization({
      authorizationId,
      projectId: dto.projectId,
      serviceId: service.id,
      ctx: dto.ctx,
      serverUrl: getServiceServerUrl(service.config)!,
      personal: true
    });

    try {
      return await agentVaultPersonalValueDAL.transaction(async (tx) => {
        const current = await agentVaultServiceDAL.lockForPersonalValues(service.id, tx);
        if (!current) throw new NotFoundError({ message: `Service with ID '${dto.serviceId}' not found` });
        // The tokens were issued for the server and client the first read named. An admin pointing the service
        // elsewhere since deleted every member's connection, and this one must not come back after it.
        if (!isMemberProvidedOauth(current) || memberOauthSetupOf(current) !== memberOauthSetupOf(service)) {
          throw new ConflictError({ message: SERVICE_CHANGED_DURING_SAVE_MESSAGE });
        }
        // The same goes for a change made while the member was still signing in, before this save's first read.
        if (claim.record.memberSetup !== memberOauthSetupOf(current)) {
          throw new ConflictError({
            message:
              "An admin changed how members sign in to this service while you were connecting your account. Connect it again."
          });
        }
        await lockMembership({ projectId: dto.projectId, owner }, tx);

        const existing = await agentVaultPersonalValueDAL.lockForOwnerAndService({ serviceId: service.id, owner }, tx);
        const previous = existing.find((row) => row.field === AgentVaultVariableReferenceField.CredentialValue)
          ?.oauthConfig as TAgentVaultOauthConfig | null | undefined;
        // Scopes the server asked for carry over only at the same issuer, as they do for a shared connection.
        const { config, encryptedCredential } = agentVaultOauthService.buildCredentialFromAuthorization(claim.record, {
          previousRequiredScopes: previous?.issuer === claim.record.issuer ? previous.requiredScopes : []
        });
        if (existing.length) {
          await agentVaultPersonalValueDAL.delete({ $in: { id: existing.map((row) => row.id) } }, tx);
        }
        await agentVaultPersonalValueDAL.create(
          {
            serviceId: service.id,
            field: AgentVaultVariableReferenceField.CredentialValue,
            ...ownerColumns(owner),
            encryptedValue: encryptedCredential,
            oauthConfig: config
          },
          tx
        );

        const [projected] = await loadServices(
          {
            projectId: dto.projectId,
            owner,
            accessBundleIds: null,
            serviceId: service.id,
            withVariableReferences: false
          },
          tx
        );
        return { personalValues: projected };
      });
    } catch (err) {
      await claim.restore();
      if (isUniqueViolation(err)) {
        throw new ConflictError({
          message: "Your account for this service was connected by another request at the same time. Connect it again."
        });
      }
      if (hasPostgresErrorCode(err, DatabaseErrorCode.ForeignKeyViolation)) {
        throw new NotFoundError({ message: `Service with ID '${dto.serviceId}' not found` });
      }
      throw err;
    }
  };

  const setPersonalValues = async (input: TSetPersonalValuesDTO) => {
    assertNotScopeNarrowed(input.ctx);
    const { values, credentialType, ...dto } = input;

    const { owner, service } = await findReachableService(dto);
    if (credentialType && credentialType !== service.credentialType) {
      throw new ConflictError({ message: SERVICE_CHANGED_DURING_SAVE_MESSAGE });
    }
    if (isMemberProvidedOauth(service)) {
      throw new BadRequestError({
        message: `The service '${service.name}' takes each member's own OAuth sign-in, not a typed value. A user connects their account from the access bundle page in Infisical. A machine identity can't connect one, so start the session on behalf of a user who has.`
      });
    }

    const memberProvidedFields = (service.memberProvidedFields ?? []) as TAgentVaultMemberProvidedField[];
    if (!memberProvidedFields.length) {
      throw new BadRequestError({
        message: `The service '${service.name}' doesn't take any values from its members. Its admin sets the whole credential.`
      });
    }

    const name = (field: TAgentVaultMemberProvidedField) => fieldName(service.credentialType, field);
    const seen = new Set<string>();
    values.forEach(({ field }) => {
      if (seen.has(field)) {
        throw new BadRequestError({ message: `Send '${field}' once. It appears more than once in values.` });
      }
      seen.add(field);
      if (!memberProvidedFields.includes(field)) {
        throw new BadRequestError({
          message: `The service '${service.name}' doesn't take a ${name(field)} ('${field}') from you. Send only ${memberProvidedFields.map((el) => `'${el}'`).join(" and ")}.`
        });
      }
    });

    const variables = values.some(({ value }) => findVariableKeys(value).length)
      ? await agentVaultVariableDAL.findKeys({ projectId: dto.projectId, owner })
      : [];
    const idOfKey = new Map(variables.map((variable) => [variable.key, variable.id]));
    values.forEach(({ field, value }) => {
      const unknown = findVariableKeys(value).find((key) => !idOfKey.has(key));
      if (unknown) {
        throw new BadRequestError({
          message: `Your ${name(field)} uses ${toVariableReference(unknown)}, but you have no personal variable named '${unknown}'. Add it as a personal variable, or correct the name.`
        });
      }
    });
    const variableIds = new Set(variables.map((variable) => variable.id));

    // Encrypt before the transaction: KMS can be a network call.
    const { encryptor } = await getProjectCipher(dto.projectId);
    const sealed = values.map(({ field, value }) => {
      const stored = toStoredVariableReferences(value, idOfKey);
      return {
        field,
        stored,
        encryptedValue: encryptor({ plainText: Buffer.from(JSON.stringify({ value: stored })) }).cipherTextBlob
      };
    });

    // Read off the stored text, the way resolve reads it, never off the request.
    const referencedByField = new Map<string, string[]>(
      sealed.map(({ field, stored }) => [
        field,
        [...new Set(findStoredVariableIds(stored))].filter((variableId) => variableIds.has(variableId))
      ])
    );
    const referenced = [...new Set([...referencedByField.values()].flat())];

    const write = () =>
      agentVaultPersonalValueDAL.transaction(async (tx) => {
        const current = await agentVaultServiceDAL.lockForPersonalValues(service.id, tx);
        if (!current) throw new NotFoundError({ message: `Service with ID '${dto.serviceId}' not found` });
        if (
          current.credentialType !== service.credentialType ||
          !sameMemberProvidedFields(current.memberProvidedFields, service.memberProvidedFields)
        ) {
          throw new ConflictError({ message: SERVICE_CHANGED_DURING_SAVE_MESSAGE });
        }
        // A move deletes every member's values, so values typed for where or how the service connected before must
        // not land after it.
        const move = serviceMoveOf(service, current);
        if (move) throw new ConflictError({ message: SERVICE_MOVED_DURING_SAVE_MESSAGE[move] });
        await lockMembership({ projectId: dto.projectId, owner }, tx);

        // Before the values: a variable delete locks the variable and then deletes values.
        const present = await agentVaultVariableDAL.lockForReference(
          { projectId: dto.projectId, owner, variableIds: referenced },
          tx
        );
        if (present.length !== referenced.length) {
          throw new BadRequestError({ message: VARIABLE_DELETED_DURING_SAVE_MESSAGE });
        }

        // A field left out keeps its saved value, so a member adds a newly required field without retyping the rest.
        // What they send replaces what was saved for those fields, and the reference rows cascade with it.
        const existing = await agentVaultPersonalValueDAL.lockForOwnerAndService({ serviceId: service.id, owner }, tx);
        const missing = memberProvidedFields.find(
          (field) => !seen.has(field) && !existing.some((row) => row.field === field)
        );
        if (missing) {
          throw new BadRequestError({
            message: `The service '${service.name}' needs your ${name(missing)}. Send '${missing}' with your other values.`
          });
        }
        const replacedRows = existing.filter((row) => seen.has(row.field));
        if (replacedRows.length) {
          await agentVaultPersonalValueDAL.delete({ $in: { id: replacedRows.map((row) => row.id) } }, tx);
        }
        const saved = await agentVaultPersonalValueDAL.insertMany(
          sealed.map(({ field, encryptedValue }) => ({
            serviceId: service.id,
            field,
            ...ownerColumns(owner),
            encryptedValue
          })),
          tx
        );

        const referenceRows: TAgentVaultPersonalValueReferencesInsert[] = saved.flatMap((row) =>
          (referencedByField.get(row.field) ?? []).map((variableId) => ({
            personalValueId: row.id,
            variableId
          }))
        );
        if (referenceRows.length) await agentVaultPersonalValueReferenceDAL.insertMany(referenceRows, tx);

        const [projected] = await loadServices(
          { projectId: dto.projectId, owner, accessBundleIds: null, serviceId: service.id },
          tx
        );
        return { personalValues: projected };
      });

    try {
      return await write();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError({
          message: "Your values for this service were saved by another request at the same time. Save them again."
        });
      }
      if (hasPostgresConstraintViolation(err, DatabaseErrorCode.ForeignKeyViolation, REFERENCE_VARIABLE_FOREIGN_KEY)) {
        throw new BadRequestError({ message: VARIABLE_DELETED_DURING_SAVE_MESSAGE });
      }
      // The only other key a save can trip is the service's, deleted while the save ran.
      if (hasPostgresErrorCode(err, DatabaseErrorCode.ForeignKeyViolation)) {
        throw new NotFoundError({ message: `Service with ID '${dto.serviceId}' not found` });
      }
      throw err;
    }
  };

  // Values outlive the caller's access to the service, so they can delete their own for a service they can no longer
  // use. Without values of theirs, such a service still reads like one that does not exist.
  const deletePersonalValues = async (dto: TPersonalValuesByServiceDTO) => {
    assertNotScopeNarrowed(dto.ctx);
    const { owner, service, canUse } = await findServiceForCaller(dto);

    return agentVaultPersonalValueDAL.transaction(async (tx) => {
      const existing = await agentVaultPersonalValueDAL.lockForOwnerAndService({ serviceId: service.id, owner }, tx);
      if (!existing.length) {
        if (!canUse) throw serviceNotFound(dto.serviceId);
        throw new NotFoundError({ message: `You haven't set any values for the service '${service.name}'.` });
      }
      await agentVaultPersonalValueDAL.delete({ $in: { id: existing.map((row) => row.id) } }, tx);

      const [projected] = canUse
        ? await loadServices({ projectId: dto.projectId, owner, accessBundleIds: null, serviceId: service.id }, tx)
        : [];
      return {
        personalValues: projected ?? {
          serviceId: service.id,
          serviceName: service.name,
          hostPattern: service.hostPattern,
          accessBundleId: null,
          accessBundleName: null,
          credentialType: service.credentialType as TPersonalValueCredentialType,
          isConfigured: false,
          fields: []
        }
      };
    });
  };

  return { findStatusesForOwner, setPersonalValues, connectOauth, deletePersonalValues };
};
