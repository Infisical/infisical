import { Knex } from "knex";

import { AccessScope } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TAiServiceFactory } from "@app/services/ai/ai-service";
import { TAiJudgeResult } from "@app/services/ai/ai-types";
import {
  AI_CONTEXT_APPS,
  buildAppConnectionAiTools,
  listAppConnectionAiTools
} from "@app/services/app-connection/app-connection-ai-tools";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { APP_CONNECTION_NAME_MAP } from "@app/services/app-connection/app-connection-maps";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { TAppConnection } from "@app/services/app-connection/app-connection-types";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { TIdentityDALFactory } from "@app/services/identity/identity-dal";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TApprovalPolicyAutoApprovalDALFactory } from "./auto-approval-dal";
import {
  evaluateAutoApprovalRules,
  getAutoApprovalSubjectKey,
  getAvailableAutoApprovalConstraints,
  isAiCondition,
  filterAvailableAutoApprovalApps,
  isAutoApprovalAiAvailable,
  isAutoApprovalConstraintAvailable,
  TAiConditionResult,
  TResolvedAutoApprovalSubject
} from "./auto-approval-fns";
import {
  AUTO_APPROVAL_APPS,
  AUTO_APPROVAL_FIELD_APPS,
  AUTO_APPROVAL_REQUESTER_APPS,
  getAutoApprovalProvider
} from "./auto-approval-providers";
import {
  isRequesterCheck,
  isRequesterCheckValueTypeOffered,
  parseRequesterCheckValue,
  REQUESTER_CHECKS,
  RequesterCheckValueType,
  toRequesterCheckValue,
  TRequesterCheckFacts,
  TRequesterCheckRequester
} from "./auto-approval-requester-checks";
import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_CONSTRAINT_LABEL,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AUTO_APPROVAL_UNUSED_CONSTRAINT,
  AUTO_APPROVAL_UNUSED_CONSTRAINT_LABEL,
  AutoApprovalConstraintValue,
  TAutoApprovalAvailability,
  TAutoApprovalConfig,
  TAutoApprovalConstraint,
  TAutoApprovalContext,
  TAutoApprovalEvidence,
  TAutoApprovalInputValue,
  TAutoApprovalPolicyResponse,
  TAutoApprovalProviderDeps,
  TParsedAutoApprovalInput,
  TStoredAutoApproval
} from "./auto-approval-types";

const RESOLVE_TIMEOUT_MS = 20_000;
// Leaves room for the record lookups so the request stays under common 60s proxy timeouts
const AI_EVALUATION_BUDGET_MS = 30_000;
const AI_MIN_REMAINING_MS = 5_000;

type TConstraintDefinition = Pick<
  TAutoApprovalConstraint<unknown, unknown>,
  "label" | "value" | "maxValues" | "policyTypes" | "requires"
>;

const isOfferedToPolicyType = (
  constraint: Pick<TConstraintDefinition, "policyTypes">,
  policyType: ApprovalPolicyType
) => !constraint.policyTypes || constraint.policyTypes.includes(policyType);

const UNUSED_CONSTRAINT: TConstraintDefinition = {
  label: AUTO_APPROVAL_UNUSED_CONSTRAINT_LABEL,
  value: AutoApprovalConstraintValue.None
};

// A subject the requester links offers the reuse check on top of its provider's own checks
const getConstraintDefinition = (
  subject: { input: unknown; constraints: Record<string, TConstraintDefinition> },
  constraintId: string
): TConstraintDefinition | undefined => {
  if (subject.input && constraintId === AUTO_APPROVAL_UNUSED_CONSTRAINT) return UNUSED_CONSTRAINT;
  return Object.hasOwn(subject.constraints, constraintId) ? subject.constraints[constraintId] : undefined;
};

// The subjects and checks a connection offers in the catalog, leaving out what the availability doesn't allow
const getCatalogSubjects = (
  app: AppConnection,
  policyType: ApprovalPolicyType,
  availability?: TAutoApprovalAvailability
) => {
  const provider = getAutoApprovalProvider(app);
  if (!provider) return [];

  return Object.entries(provider.subjects).flatMap(([subjectId, subject]) => {
    const constraints = [
      ...Object.entries(subject.constraints)
        .filter(([, constraint]) => isOfferedToPolicyType(constraint, policyType))
        .map(([constraintId, constraint]) => ({
          id: constraintId,
          label: constraint.label,
          value: constraint.value,
          hasOptions: Boolean(constraint.listOptions),
          requires: constraint.requires ?? []
        })),
      ...(subject.input
        ? [{ id: AUTO_APPROVAL_UNUSED_CONSTRAINT, ...UNUSED_CONSTRAINT, hasOptions: false, requires: [] }]
        : [])
    ].filter((constraint) => isAutoApprovalConstraintAvailable(availability, app, subjectId, constraint.id));
    if (!constraints.length) return [];

    return [
      {
        id: subjectId,
        label: subject.label,
        input: subject.input ? { label: subject.input.label, placeholder: subject.input.placeholder } : null,
        constraints
      }
    ];
  });
};

type TAutoApprovalServiceFactoryDep = {
  approvalPolicyAutoApprovalDAL: TApprovalPolicyAutoApprovalDALFactory;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "find">;
  appConnectionService: Pick<
    TAppConnectionServiceFactory,
    "validateAppConnectionUsageById" | "listAvailableAppConnectionsForUser"
  >;
  aiService: Pick<TAiServiceFactory, "getOrgAiModel" | "runJudge">;
  kmsDataKeyService: TKmsDataKeyService;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">;
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "runWithPoolFailover">;
  membershipDAL: Pick<TMembershipDALFactory, "find">;
  userDAL: Pick<TUserDALFactory, "find">;
  groupDAL: Pick<TGroupDALFactory, "find">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find" | "findUserGroupMembershipsInProjectByUserIds">;
  identityDAL: Pick<TIdentityDALFactory, "find">;
  identityGroupMembershipDAL: Pick<
    TIdentityGroupMembershipDALFactory,
    "find" | "findIdentityGroupMembershipsInProjectByIdentityIds"
  >;
};

export type TAutoApprovalServiceFactory = ReturnType<typeof autoApprovalServiceFactory>;

// Aborts the work on timeout, so a slow service isn't still being called after the result stopped mattering
const withTimeout = async <T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> => {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new BadRequestError({ message }));
          controller.abort();
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const getAppName = (app: string) => APP_CONNECTION_NAME_MAP[app as keyof typeof APP_CONNECTION_NAME_MAP] ?? app;

export const autoApprovalServiceFactory = ({
  approvalPolicyAutoApprovalDAL,
  appConnectionDAL,
  appConnectionService,
  aiService,
  kmsDataKeyService,
  gatewayV2Service,
  gatewayPoolService,
  membershipDAL,
  userDAL,
  groupDAL,
  userGroupMembershipDAL,
  identityDAL,
  identityGroupMembershipDAL
}: TAutoApprovalServiceFactoryDep) => {
  const providerDeps: TAutoApprovalProviderDeps = { gatewayV2Service, gatewayPoolService };

  const $loadConnection = async ({
    connectionId,
    orgId,
    projectId,
    tx
  }: {
    connectionId: string;
    orgId: string;
    projectId: string;
    tx?: Knex;
  }): Promise<TAppConnection | null> => {
    const raw = await appConnectionDAL.findById(connectionId, tx);
    if (!raw || raw.orgId !== orgId || (raw.projectId && raw.projectId !== projectId)) return null;
    return decryptAppConnection(raw, kmsDataKeyService);
  };

  const $findGroupIdsInProject = async (projectId: string, groupIds: string[], tx?: Knex) => {
    const memberships = await membershipDAL.find(
      { scope: AccessScope.Project, scopeProjectId: projectId, $in: { actorGroupId: groupIds } },
      { tx }
    );
    return new Set(memberships.flatMap(({ actorGroupId }) => (actorGroupId ? [actorGroupId] : [])));
  };

  // A user belongs to the project directly or through one of its groups
  const $findUserIdsInProject = async (projectId: string, userIds: string[]) => {
    const [direct, viaGroup] = await Promise.all([
      membershipDAL.find({ scope: AccessScope.Project, scopeProjectId: projectId, $in: { actorUserId: userIds } }),
      userGroupMembershipDAL.findUserGroupMembershipsInProjectByUserIds(userIds, projectId)
    ]);
    return new Set([...direct.flatMap(({ actorUserId }) => (actorUserId ? [actorUserId] : [])), ...viaGroup]);
  };

  const $findIdentityIdsInProject = async (projectId: string, identityIds: string[]) => {
    const [direct, viaGroup] = await Promise.all([
      membershipDAL.find({
        scope: AccessScope.Project,
        scopeProjectId: projectId,
        $in: { actorIdentityId: identityIds }
      }),
      identityGroupMembershipDAL.findIdentityGroupMembershipsInProjectByIdentityIds(identityIds, projectId)
    ]);
    return new Set([
      ...direct.flatMap(({ actorIdentityId }) => (actorIdentityId ? [actorIdentityId] : [])),
      ...viaGroup
    ]);
  };

  const $findRequesterGroupIds = async (requester: TRequesterCheckRequester, groupIds: string[], tx?: Knex) => {
    const memberships =
      requester.type === RequesterCheckValueType.Identity
        ? await identityGroupMembershipDAL.find({ identityId: requester.id, $in: { groupId: groupIds } }, { tx })
        : await userGroupMembershipDAL.find({ userId: requester.id, $in: { groupId: groupIds } }, { tx });
    return memberships.map(({ groupId }) => groupId);
  };

  const $resolveRequesterChecks = async ({
    projectId,
    requester,
    conditions,
    tx
  }: {
    projectId: string;
    requester: TRequesterCheckRequester;
    conditions: { values: string[] }[];
    tx?: Knex;
  }): Promise<{ facts: TRequesterCheckFacts | null; error: string | null }> => {
    const named = conditions.flatMap((condition) =>
      condition.values.flatMap((value) => parseRequesterCheckValue(value) ?? [])
    );
    const idsOf = (type: RequesterCheckValueType) => [
      ...new Set(named.filter((value) => value.type === type).map(({ id }) => id))
    ];
    const userIds = idsOf(RequesterCheckValueType.User);
    const groupIds = idsOf(RequesterCheckValueType.Group);
    const identityIds = idsOf(RequesterCheckValueType.Identity);

    try {
      const [users, groups, identities, requesterGroupIds, groupIdsInProject] = await Promise.all([
        userIds.length ? userDAL.find({ $in: { id: userIds } }, { tx }) : [],
        groupIds.length ? groupDAL.find({ $in: { id: groupIds } }, { tx }) : [],
        identityIds.length ? identityDAL.find({ $in: { id: identityIds } }, { tx }) : [],
        groupIds.length ? $findRequesterGroupIds(requester, groupIds, tx) : [],
        groupIds.length ? $findGroupIdsInProject(projectId, groupIds, tx) : new Set<string>()
      ]);

      return {
        facts: {
          requester,
          // A named group counts only while it's a member of the project
          groupIds: requesterGroupIds.filter((groupId) => groupIdsInProject.has(groupId)),
          names: Object.fromEntries([
            ...users.map((user): [string, string] => [
              toRequesterCheckValue(RequesterCheckValueType.User, user.id),
              [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email || user.username
            ]),
            ...groups.map((group): [string, string] => [
              toRequesterCheckValue(RequesterCheckValueType.Group, group.id),
              group.name
            ]),
            ...identities.map((identity): [string, string] => [
              toRequesterCheckValue(RequesterCheckValueType.Identity, identity.id),
              identity.name
            ])
          ])
        },
        error: null
      };
    } catch (error) {
      logger.error(
        error,
        `Auto-approval requester check lookup failed [requesterId=${requester.id}] [requesterType=${requester.type}] [projectId=${projectId}]`
      );
      return { facts: null, error: "Couldn't look up the requester's groups in Infisical" };
    }
  };

  const validateConfig = async ({
    projectId,
    config,
    actor,
    policyType,
    availability
  }: {
    projectId: string;
    config: TAutoApprovalConfig;
    actor: TActorContext;
    policyType: ApprovalPolicyType;
    // Leaving it out allows every provider and condition in the registry
    availability?: TAutoApprovalAvailability;
  }): Promise<TAutoApprovalConfig> => {
    const connectionIds = [
      ...new Set([
        ...config.inputs.map((input) => input.connectionId),
        ...config.rules.flatMap((rule) =>
          rule.conditions.flatMap((condition) =>
            !isAiCondition(condition) && condition.connectionId ? [condition.connectionId] : []
          )
        )
      ])
    ];
    const contextConnectionIds = [
      ...new Set(
        config.rules.flatMap((rule) =>
          rule.conditions.flatMap((condition) =>
            isAiCondition(condition) ? (condition.contextConnectionIds ?? []) : []
          )
        )
      )
    ];

    if (availability) {
      config.rules.forEach((rule) => {
        const aiCondition = rule.conditions.find(
          (condition) => isAiCondition(condition) && !availability.ai.includes(condition.constraint)
        );
        if (aiCondition) {
          throw new BadRequestError({
            message: `Rule '${rule.name.trim()}' has an AI check, which can't be used for auto-approval on this type of policy. Remove the AI check.`
          });
        }
      });
    }

    if (
      config.rules.some((rule) => rule.conditions.some(isAiCondition)) &&
      !(await aiService.getOrgAiModel(actor.org.id))
    ) {
      throw new BadRequestError({
        message:
          "AI is turned off for this organization, so rules with an AI check can't be saved. Remove the AI checks, or ask an organization admin to set up AI features under Organization Settings > General."
      });
    }

    for await (const connectionId of contextConnectionIds) {
      await appConnectionService.validateAppConnectionUsageById(AI_CONTEXT_APPS, { connectionId, projectId }, actor);
    }

    const appByConnectionId = new Map<string, { app: string; name: string }>();
    for await (const connectionId of connectionIds) {
      const connection = await appConnectionService.validateAppConnectionUsageById(
        AUTO_APPROVAL_APPS,
        { connectionId, projectId },
        actor
      );
      appByConnectionId.set(connectionId, { app: connection.app, name: connection.name });
    }

    const getSubject = (connectionId: string, subjectId: string) => {
      const connection = appByConnectionId.get(connectionId);
      const subject = connection ? getAutoApprovalProvider(connection.app)?.subjects[subjectId] : undefined;
      return { connection, subject };
    };

    const inputKeys = new Set<string>();
    config.inputs.forEach((input) => {
      const key = `${input.connectionId}:${input.subject}`;
      const { connection, subject } = getSubject(input.connectionId, input.subject);

      if (!subject?.input) {
        throw new BadRequestError({
          message: `${getAppName(connection?.app ?? "")} connection '${connection?.name ?? input.connectionId}' has no '${input.subject}' to ask requesters for`
        });
      }
      if (availability && !getAvailableAutoApprovalConstraints(availability, connection?.app ?? "", input.subject)) {
        throw new BadRequestError({
          message: `The ${subject.input.label} field from ${getAppName(connection?.app ?? "")} connection '${connection?.name ?? input.connectionId}' can't be used for auto-approval on this type of policy`
        });
      }
      if (inputKeys.has(key)) {
        throw new BadRequestError({
          message: `The ${subject.input.label} field from '${connection?.name}' is added more than once`
        });
      }
      inputKeys.add(key);
    });

    // A request reads every rule's values for a check together, so a cap on them applies to the whole policy
    const valuesByCheck = new Map<string, Set<string>>();
    // The users, groups and machine identities the requester checks name, each with a rule naming it for the error
    const ruleByNamedId: Record<RequesterCheckValueType, Map<string, string>> = {
      [RequesterCheckValueType.User]: new Map(),
      [RequesterCheckValueType.Group]: new Map(),
      [RequesterCheckValueType.Identity]: new Map()
    };
    const offersIdentities = isRequesterCheckValueTypeOffered(RequesterCheckValueType.Identity, policyType);
    const rules = config.rules.map((rule) => {
      const name = rule.name.trim();
      const connectionIdByKind = new Map<string, string>();

      if (rule.conditions.filter(isAiCondition).length > 1) {
        throw new BadRequestError({
          message: `Rule '${name}' has more than one AI check. Combine their instructions into one.`
        });
      }

      const conditions = rule.conditions.map((condition) => {
        if (isAiCondition(condition)) {
          const check = `AI ${AUTO_APPROVAL_AI_CONSTRAINT_LABEL}`;
          if (condition.connectionId) {
            throw new BadRequestError({
              message: `Rule '${name}': '${check}' doesn't take a connection. Add connections it can read from as context instead.`
            });
          }
          if (condition.constraint !== AUTO_APPROVAL_AI_CONSTRAINT) {
            throw new BadRequestError({
              message: `Rule '${name}' uses '${condition.constraint}', which is not a check on AI. Use: ${AUTO_APPROVAL_AI_CONSTRAINT}`
            });
          }
          if (condition.values.length) {
            throw new BadRequestError({ message: `Rule '${name}': '${check}' takes no values` });
          }
          const prompt = condition.prompt?.trim();
          if (!prompt) {
            throw new BadRequestError({
              message: `Rule '${name}': write the instructions the AI checks requests against`
            });
          }
          return {
            ...condition,
            connectionId: null,
            values: [],
            prompt,
            contextConnectionIds: [...new Set(condition.contextConnectionIds ?? [])]
          };
        }

        if (condition.prompt || condition.contextConnectionIds?.length) {
          throw new BadRequestError({
            message: `Rule '${name}': only AI checks take instructions and context connections`
          });
        }

        if (isRequesterCheck(condition)) {
          const constraint = Object.hasOwn(REQUESTER_CHECKS.constraints, condition.constraint)
            ? REQUESTER_CHECKS.constraints[condition.constraint]
            : undefined;
          if (!constraint) {
            throw new BadRequestError({
              message: `Rule '${name}' uses '${condition.constraint}', which is not a check on the requester's Infisical user or groups. Use one of: ${Object.keys(
                REQUESTER_CHECKS.constraints
              ).join(", ")}`
            });
          }

          const values = [...new Set(condition.values.map((value) => value.trim()).filter(Boolean))];
          const check = `${REQUESTER_CHECKS.label} ${constraint.label}`;
          if (availability && !availability.requesterCheck.includes(condition.constraint)) {
            throw new BadRequestError({
              message: `Rule '${name}': '${check}' can't be used for auto-approval on this type of policy`
            });
          }
          if (!values.length) {
            throw new BadRequestError({ message: `Rule '${name}': '${check}' needs at least one value` });
          }

          values.forEach((value) => {
            const named = parseRequesterCheckValue(value);
            if (!named) {
              throw new BadRequestError({
                message: offersIdentities
                  ? `Rule '${name}': '${check}' takes users as 'user:<id>', groups as 'group:<id>' and machine identities as 'identity:<id>', and '${value}' is none of them`
                  : `Rule '${name}': '${check}' takes users as 'user:<id>' and groups as 'group:<id>', and '${value}' is neither`
              });
            }
            if (!isRequesterCheckValueTypeOffered(named.type, policyType)) {
              throw new BadRequestError({
                message: `Rule '${name}': '${check}' can't name machine identities on this type of policy`
              });
            }
            ruleByNamedId[named.type].set(named.id, name);
          });

          return { ...condition, connectionId: null, values, prompt: null, contextConnectionIds: [] };
        }

        if (!condition.connectionId) {
          throw new BadRequestError({
            message: `Rule '${name}' checks '${condition.subject}' without saying which connection to read it from`
          });
        }

        const isRequester = condition.subject === AUTO_APPROVAL_REQUESTER_SUBJECT;
        const { connection, subject } = getSubject(condition.connectionId, condition.subject);
        const connectionName = connection?.name ?? condition.connectionId;

        if (!subject || (isRequester ? subject.input !== null : subject.input === null)) {
          throw new BadRequestError({
            message: `Rule '${name}' checks '${condition.subject}', which ${getAppName(connection?.app ?? "")} connection '${connectionName}' does not offer`
          });
        }
        if (!isRequester && !inputKeys.has(`${condition.connectionId}:${condition.subject}`)) {
          throw new BadRequestError({
            message: `Rule '${name}' checks the ${subject.label} from '${connectionName}'. Add it to the request form fields first.`
          });
        }

        const kind = `${connection?.app}:${condition.subject}`;
        const otherConnectionId = connectionIdByKind.get(kind);
        if (otherConnectionId && otherConnectionId !== condition.connectionId) {
          throw new BadRequestError({
            message: `Rule '${name}' checks the ${subject.label} from both '${appByConnectionId.get(otherConnectionId)?.name ?? otherConnectionId}' and '${connectionName}'. A rule can only check the ${subject.label} from one connection.`
          });
        }
        connectionIdByKind.set(kind, condition.connectionId);

        const constraint = getConstraintDefinition(subject, condition.constraint);
        if (!constraint) {
          throw new BadRequestError({
            message: `Rule '${name}' uses '${condition.constraint}', which is not a check on the ${subject.label}. Use one of: ${Object.keys(
              subject.constraints
            ).join(", ")}`
          });
        }

        const values = [...new Set(condition.values.map((value) => value.trim()).filter(Boolean))];
        const check = `${subject.label} ${constraint.label}`;

        if (!isOfferedToPolicyType(constraint, policyType)) {
          throw new BadRequestError({
            message: `Rule '${name}': '${check}' from ${getAppName(connection?.app ?? "")} can't be used for auto-approval on this type of policy`
          });
        }

        if (availability) {
          const available =
            getAvailableAutoApprovalConstraints(availability, connection?.app ?? "", condition.subject) ?? [];
          if (!available.includes(condition.constraint)) {
            const appName = getAppName(connection?.app ?? "");
            throw new BadRequestError({
              message: available.length
                ? `Rule '${name}': '${check}' from ${appName} can't be used for auto-approval on this type of policy. Use one of: ${available
                    .map((constraintId) => getConstraintDefinition(subject, constraintId)?.label ?? constraintId)
                    .join(", ")}`
                : `Rule '${name}' checks the ${subject.label} from ${appName}, which can't be used for auto-approval on this type of policy`
            });
          }
        }

        const missing = constraint.requires?.find(
          (required) =>
            !rule.conditions.some(
              (other) =>
                other.connectionId === condition.connectionId &&
                other.subject === condition.subject &&
                other.constraint === required.constraint
            )
        );
        if (missing) {
          const requiredLabel = getConstraintDefinition(subject, missing.constraint)?.label ?? missing.constraint;
          throw new BadRequestError({
            message: `Rule '${name}': '${check}' also needs '${subject.label} ${requiredLabel}' in the same rule. Without it, the check ${missing.reason}.`
          });
        }

        if (constraint.value === AutoApprovalConstraintValue.None && values.length) {
          throw new BadRequestError({ message: `Rule '${name}': '${check}' takes no values` });
        }
        if (constraint.value === AutoApprovalConstraintValue.One && values.length !== 1) {
          throw new BadRequestError({
            message: `Rule '${name}': '${check}' takes exactly one value`
          });
        }
        if (constraint.value === AutoApprovalConstraintValue.Many && values.length === 0) {
          throw new BadRequestError({
            message: `Rule '${name}': '${check}' needs at least one value`
          });
        }

        if (constraint.maxValues) {
          const checkKey = `${condition.connectionId}:${condition.subject}:${condition.constraint}`;
          const checkValues = new Set([...(valuesByCheck.get(checkKey) ?? []), ...values]);
          if (checkValues.size > constraint.maxValues) {
            throw new BadRequestError({
              message: `The rules give '${check}' from '${connectionName}' ${checkValues.size} different values. A policy can give it at most ${constraint.maxValues} across all of its rules.`
            });
          }
          valuesByCheck.set(checkKey, checkValues);
        }

        return { ...condition, values, prompt: null, contextConnectionIds: [] };
      });

      return { name, conditions };
    });

    const ruleByUserId = ruleByNamedId[RequesterCheckValueType.User];
    const ruleByGroupId = ruleByNamedId[RequesterCheckValueType.Group];
    const ruleByIdentityId = ruleByNamedId[RequesterCheckValueType.Identity];
    if (ruleByUserId.size) {
      const userIds = await $findUserIdsInProject(projectId, [...ruleByUserId.keys()]);
      const missing = [...ruleByUserId].find(([userId]) => !userIds.has(userId));
      if (missing) {
        throw new BadRequestError({
          message: `Rule '${missing[1]}' checks for user '${missing[0]}', who isn't a member of the policy's project`
        });
      }
    }
    if (ruleByGroupId.size) {
      const groupIds = await $findGroupIdsInProject(projectId, [...ruleByGroupId.keys()]);
      const missing = [...ruleByGroupId].find(([groupId]) => !groupIds.has(groupId));
      if (missing) {
        throw new BadRequestError({
          message: `Rule '${missing[1]}' checks for group '${missing[0]}', which isn't a member of the policy's project`
        });
      }
    }
    if (ruleByIdentityId.size) {
      const identityIds = await $findIdentityIdsInProject(projectId, [...ruleByIdentityId.keys()]);
      const missing = [...ruleByIdentityId].find(([identityId]) => !identityIds.has(identityId));
      if (missing) {
        throw new BadRequestError({
          message: `Rule '${missing[1]}' checks for machine identity '${missing[0]}', which isn't a member of the policy's project`
        });
      }
    }

    return { inputs: config.inputs, rules };
  };

  const replaceConfig = (policyId: string, config: TAutoApprovalConfig, tx: Knex) =>
    approvalPolicyAutoApprovalDAL.replaceForPolicy(policyId, config, tx);

  const findByPolicyIds = (policyIds: string[], tx?: Knex) =>
    approvalPolicyAutoApprovalDAL.findByPolicyIds(policyIds, tx);

  const toPolicyResponse = (stored?: TStoredAutoApproval): TAutoApprovalPolicyResponse => ({
    inputs: (stored?.inputs ?? []).map(({ id, connectionId, subject }) => ({ id, connectionId, subject })),
    rules: (stored?.rules ?? []).map((rule) => ({
      id: rule.id,
      name: rule.name,
      conditions: rule.conditions.map(
        ({ id, connectionId, subject, constraint, values, prompt, contextConnectionIds }) => ({
          id,
          connectionId,
          subject,
          constraint,
          values,
          prompt,
          contextConnectionIds
        })
      )
    }))
  });

  const hasRuleWithoutInputs = (stored?: TStoredAutoApproval) =>
    Boolean(
      stored?.rules.some(
        (rule) => rule.conditions.length > 0 && rule.conditions.every((condition) => !condition.inputId)
      )
    );

  // The inputs a request form shows for a policy, labelled by the provider
  const getInputDetails = async (stored: TStoredAutoApproval | undefined) => {
    if (!stored?.inputs.length) return [];

    const connections = await appConnectionDAL.find({ $in: { id: stored.inputs.map((input) => input.connectionId) } });
    const connectionById = new Map(connections.map((connection) => [connection.id, connection]));

    return stored.inputs.flatMap((input) => {
      const connection = connectionById.get(input.connectionId);
      const definition = connection
        ? getAutoApprovalProvider(connection.app)?.subjects[input.subject]?.input
        : undefined;
      if (!connection || !definition) return [];
      return [
        {
          connectionId: input.connectionId,
          connectionName: connection.name,
          subject: input.subject,
          label: definition.label,
          placeholder: definition.placeholder
        }
      ];
    });
  };

  // Rejects a malformed value up front with the provider's format message, before anything is created
  const parseInputValues = async ({
    stored,
    values,
    orgId,
    projectId
  }: {
    stored: TStoredAutoApproval | undefined;
    values: TAutoApprovalInputValue[];
    orgId: string;
    projectId: string;
  }): Promise<TParsedAutoApprovalInput[]> => {
    const provided = values.filter((entry) => entry.value.trim());
    if (!provided.length) return [];

    const seen = new Set<string>();
    const parsed: TParsedAutoApprovalInput[] = [];

    for await (const entry of provided) {
      const key = `${entry.connectionId}:${entry.subject}`;
      const input = stored?.inputs.find(
        (candidate) => candidate.connectionId === entry.connectionId && candidate.subject === entry.subject
      );
      if (!input) {
        throw new BadRequestError({
          message: `This approval policy doesn't ask for '${entry.subject}' from connection '${entry.connectionId}'`
        });
      }
      if (seen.has(key)) {
        throw new BadRequestError({
          message: `'${entry.subject}' from connection '${entry.connectionId}' was provided more than once`
        });
      }
      seen.add(key);

      const connection = await $loadConnection({ connectionId: entry.connectionId, orgId, projectId });
      const definition = connection ? getAutoApprovalProvider(connection.app)?.subjects[entry.subject]?.input : null;
      if (!connection || !definition) {
        throw new BadRequestError({
          message:
            "The connection behind this request form field is no longer available. Ask an admin to update the approval policy."
        });
      }

      const id = definition.parse(entry.value, connection);
      parsed.push({
        inputId: input.id,
        connectionId: entry.connectionId,
        subject: entry.subject,
        label: definition.label,
        value: entry.value.trim(),
        id,
        url: definition.getUrl?.(id, connection) ?? null
      });
    }

    return parsed;
  };

  // Network calls happen here, so callers must not hold a transaction open around it
  const evaluate = async ({
    stored,
    parsedInputs,
    isRecordUsed,
    orgId,
    projectId,
    requester,
    ctx,
    tx
  }: {
    stored: TStoredAutoApproval;
    parsedInputs: TParsedAutoApprovalInput[];
    // Whether an earlier approved request on the policy already linked this record
    isRecordUsed: (record: {
      connectionId: string;
      subject: string;
      stableId: string;
      recordId: string;
    }) => Promise<boolean>;
    orgId: string;
    projectId: string;
    // The requesting user or machine identity, whom the requester checks look up
    requester: TRequesterCheckRequester;
    ctx: TAutoApprovalContext;
    tx?: Knex;
  }): Promise<TAutoApprovalEvidence> => {
    const targets = new Map<
      string,
      {
        connectionId: string;
        subject: string;
        inputId: string | null;
        valuesByConstraint: Map<string, Set<string>>;
      }
    >();
    stored.rules.forEach((rule) =>
      rule.conditions.forEach((condition) => {
        if (isAiCondition(condition) || !condition.connectionId) return;
        const key = getAutoApprovalSubjectKey(condition);
        const target = targets.get(key) ?? {
          connectionId: condition.connectionId,
          subject: condition.subject,
          inputId: condition.inputId,
          valuesByConstraint: new Map<string, Set<string>>()
        };
        target.valuesByConstraint.set(
          condition.constraint,
          new Set([...(target.valuesByConstraint.get(condition.constraint) ?? []), ...condition.values])
        );
        targets.set(key, target);
      })
    );

    const connections = new Map<string, Promise<TAppConnection | null>>();
    const loadConnection = (connectionId: string) => {
      let connection = connections.get(connectionId);
      if (!connection) {
        connection = $loadConnection({ connectionId, orgId, projectId, tx }).catch((error) => {
          logger.error(error, `Failed to load auto-approval connection [connectionId=${connectionId}]`);
          return null;
        });
        connections.set(connectionId, connection);
      }
      return connection;
    };

    const resolvedEntries = await Promise.all(
      [...targets.entries()].map(
        async ([key, target]): Promise<[string, TResolvedAutoApprovalSubject & typeof target]> => {
          const connection = await loadConnection(target.connectionId);
          const definition = connection
            ? (getAutoApprovalProvider(connection.app)?.subjects[target.subject] ?? null)
            : null;
          const label = definition?.label ?? target.subject;

          if (!connection || !definition) {
            return [
              key,
              {
                ...target,
                label,
                definition,
                facts: null,
                error: "The connection this check uses is no longer available"
              }
            ];
          }

          const parsedInput = target.inputId
            ? parsedInputs.find((input) => input.inputId === target.inputId)
            : undefined;
          if (target.inputId && !parsedInput) {
            return [
              key,
              {
                ...target,
                label,
                definition,
                facts: null,
                error: `No ${definition.input?.label ?? label} was provided`
              }
            ];
          }

          let facts: unknown;
          try {
            facts = await withTimeout(
              (signal) =>
                definition.resolve(
                  connection,
                  parsedInput?.id ?? null,
                  ctx,
                  Object.fromEntries(
                    [...target.valuesByConstraint].map(([constraintId, values]) => [constraintId, [...values]])
                  ),
                  { ...providerDeps, signal }
                ),
              RESOLVE_TIMEOUT_MS,
              `${getAppName(connection.app)} didn't respond in time`
            );
          } catch (error) {
            if (!(error instanceof BadRequestError)) {
              logger.error(error, `Auto-approval subject resolution failed [connectionId=${target.connectionId}]`);
            }
            return [
              key,
              {
                ...target,
                label,
                definition,
                facts: null,
                error: error instanceof BadRequestError ? error.message : `Couldn't reach ${getAppName(connection.app)}`
              }
            ];
          }

          const stableId = parsedInput ? (definition.getStableId?.(facts) ?? parsedInput.id) : null;
          const previouslyUsed = Boolean(
            parsedInput &&
            stableId &&
            target.valuesByConstraint.has(AUTO_APPROVAL_UNUSED_CONSTRAINT) &&
            (await isRecordUsed({
              connectionId: target.connectionId,
              subject: target.subject,
              stableId,
              recordId: parsedInput.id
            }))
          );
          return [
            key,
            {
              ...target,
              label,
              definition,
              facts,
              error: null,
              recordId: parsedInput?.id ?? null,
              stableId,
              previouslyUsed
            }
          ];
        }
      )
    );

    const resolved = new Map<
      string,
      TResolvedAutoApprovalSubject & { connectionId: string | null; subject: string; inputId: string | null }
    >(resolvedEntries);
    const requesterChecks = stored.rules.flatMap((rule) => rule.conditions.filter(isRequesterCheck));
    if (requesterChecks.length) {
      resolved.set(getAutoApprovalSubjectKey({ inputId: null, connectionId: null }), {
        connectionId: null,
        subject: AUTO_APPROVAL_REQUESTER_SUBJECT,
        inputId: null,
        label: REQUESTER_CHECKS.label,
        definition: REQUESTER_CHECKS,
        ...(await $resolveRequesterChecks({ projectId, requester, conditions: requesterChecks, tx }))
      });
    }
    const stableIdByInputId = new Map(
      [...resolved.values()].flatMap(({ inputId, stableId }) => (inputId && stableId ? [[inputId, stableId]] : []))
    );

    const aiDeadline = Date.now() + AI_EVALUATION_BUDGET_MS;

    const runAiCondition = async (condition: TStoredAutoApproval["rules"][number]["conditions"][number]) => {
      const contextConnections = await Promise.all(condition.contextConnectionIds.map(loadConnection));
      if (contextConnections.some((connection) => !connection)) {
        const error = "A connection this AI check reads from is no longer available";
        return { approve: false, reason: error, model: "", toolCalls: [], error } satisfies TAiJudgeResult;
      }

      // The connections the request form fields read from are context too, so the AI can open a linked record
      const inputConnections = (
        await Promise.all(
          [...new Set(stored.inputs.map((input) => input.connectionId))]
            .filter((connectionId) => !condition.contextConnectionIds.includes(connectionId))
            .map(loadConnection)
        )
      ).filter((connection): connection is TAppConnection =>
        Boolean(connection && AI_CONTEXT_APPS.includes(connection.app as AppConnection))
      );

      const inputs = await Promise.all(
        parsedInputs.map(async (input) => ({
          label: input.label,
          value: input.id,
          connectionName: (await loadConnection(input.connectionId))?.name ?? null
        }))
      );

      return aiService.runJudge({
        orgId,
        instructions: condition.prompt ?? "",
        request: {
          policyType: ctx.request?.policyType ?? "",
          policyName: ctx.request?.policyName ?? "",
          requester: ctx.request?.requester ?? { name: null, email: ctx.requester.email },
          justification: ctx.request?.justification ?? null,
          duration: ctx.request?.duration ?? null,
          details: ctx.request?.details ?? null,
          inputs
        },
        tools: buildAppConnectionAiTools(
          [...(contextConnections as TAppConnection[]), ...inputConnections],
          providerDeps
        ),
        deadline: aiDeadline
      });
    };

    const deterministic = evaluateAutoApprovalRules(stored.rules, resolved, ctx);
    const aiResults = new Map<string, TAiConditionResult>();
    // Rules with AI checks can't pass yet, so this is a rule without AI, and the model isn't called for nothing
    let isApproved = Boolean(deterministic.approvedByRuleId);
    for await (const rule of stored.rules) {
      const aiConditions = rule.conditions.filter(isAiCondition);
      const evaluatedRule = deterministic.rules.find((candidate) => candidate.id === rule.id);
      const othersPassed = Boolean(
        evaluatedRule?.conditions.every((condition) => isAiCondition(condition) || condition.passed)
      );

      if (isApproved) {
        aiConditions.forEach((condition) =>
          aiResults.set(condition.id, {
            passed: false,
            reason: "Not reviewed because another rule approved the request",
            ai: null
          })
        );
      } else if (!aiConditions.length) {
        // eslint-disable-next-line no-continue
        continue;
      } else if (!othersPassed) {
        aiConditions.forEach((condition) =>
          aiResults.set(condition.id, {
            passed: false,
            reason: "Not reviewed because another condition in this rule didn't pass",
            ai: null
          })
        );
      } else {
        let allApproved = true;
        for await (const condition of aiConditions) {
          if (aiDeadline - Date.now() < AI_MIN_REMAINING_MS) {
            aiResults.set(condition.id, {
              passed: false,
              reason: "Not reviewed because the AI ran out of time on earlier rules",
              ai: null
            });
            allApproved = false;
            // eslint-disable-next-line no-continue
            continue;
          }
          const result = await runAiCondition(condition);
          aiResults.set(condition.id, {
            passed: result.approve,
            reason: result.approve ? null : result.reason,
            ai: result
          });
          if (!result.approve) allApproved = false;
        }
        isApproved = allApproved;
      }
    }

    const { rules, approvedByRuleId } = evaluateAutoApprovalRules(stored.rules, resolved, ctx, aiResults);

    return {
      version: 1,
      evaluatedAt: new Date().toISOString(),
      approvedByRuleId,
      inputs: parsedInputs.map((input) => ({ ...input, stableId: stableIdByInputId.get(input.inputId) ?? input.id })),
      subjects: [...resolved.values()].map(({ connectionId, subject, inputId, facts, error }) => ({
        connectionId,
        subject,
        inputId,
        facts,
        error
      })),
      rules
    };
  };

  const getCatalog = async ({
    projectId,
    actor,
    policyType,
    availability
  }: {
    projectId: string;
    actor: TActorContext;
    policyType: ApprovalPolicyType;
    // Leaving it out lists every provider and condition in the registry
    availability?: TAutoApprovalAvailability;
  }) => {
    // Someone who manages a policy without rights to the project's own connections still sees the org's
    const listConnections = async (app: (typeof AUTO_APPROVAL_APPS)[number]) => {
      try {
        return await appConnectionService.listAvailableAppConnectionsForUser(app, actor, projectId);
      } catch (error) {
        if (error instanceof PermissionDeniedError && error.denial) {
          return appConnectionService.listAvailableAppConnectionsForUser(app, actor);
        }
        throw error;
      }
    };

    const apps = [...new Set([...AUTO_APPROVAL_APPS, ...AI_CONTEXT_APPS])];
    const [listed, aiModel] = await Promise.all([
      Promise.all(apps.map(async (app) => [app, await listConnections(app)] as const)),
      aiService.getOrgAiModel(actor.org.id)
    ]);
    const connectionsByApp = new Map(listed);

    return {
      apps: filterAvailableAutoApprovalApps(AUTO_APPROVAL_APPS, availability),
      fieldApps: filterAvailableAutoApprovalApps(AUTO_APPROVAL_FIELD_APPS, availability),
      requesterApps: filterAvailableAutoApprovalApps(AUTO_APPROVAL_REQUESTER_APPS, availability),
      ai: {
        model: isAutoApprovalAiAvailable(availability) ? (aiModel?.model ?? null) : null,
        contextApps: AI_CONTEXT_APPS,
        contextConnections: AI_CONTEXT_APPS.flatMap((app) => connectionsByApp.get(app) ?? []).map((connection) => ({
          id: connection.id,
          name: connection.name,
          app: connection.app,
          tools: listAppConnectionAiTools(connection.app)
        }))
      },
      connections: filterAvailableAutoApprovalApps(AUTO_APPROVAL_APPS, availability)
        .flatMap((app) => connectionsByApp.get(app) ?? [])
        .flatMap((connection) => {
          const subjects = getCatalogSubjects(connection.app, policyType, availability);
          return subjects.length ? [{ id: connection.id, name: connection.name, app: connection.app, subjects }] : [];
        })
    };
  };

  const listOptions = async ({
    projectId,
    actor,
    connectionId,
    subject: subjectId,
    constraint: constraintId,
    search,
    siblings,
    selected,
    policyType,
    availability
  }: {
    projectId: string;
    actor: TActorContext;
    policyType: ApprovalPolicyType;
    connectionId: string;
    subject: string;
    constraint: string;
    search?: string;
    siblings: Record<string, string[]>;
    selected: string[];
    availability?: TAutoApprovalAvailability;
  }) => {
    const connection = await appConnectionService.validateAppConnectionUsageById(
      AUTO_APPROVAL_APPS,
      { connectionId, projectId },
      actor
    );

    const constraint = getAutoApprovalProvider(connection.app)?.subjects[subjectId]?.constraints[constraintId];
    if (!constraint) {
      throw new BadRequestError({
        message: `${getAppName(connection.app)} has no '${constraintId}' check on '${subjectId}'`
      });
    }

    if (
      !constraint.listOptions ||
      !isOfferedToPolicyType(constraint, policyType) ||
      !isAutoApprovalConstraintAvailable(availability, connection.app, subjectId, constraintId)
    ) {
      return { options: [] };
    }

    return {
      options: await constraint.listOptions(
        connection,
        { search: search?.trim() || undefined, siblings, selected },
        providerDeps
      )
    };
  };

  return {
    validateConfig,
    replaceConfig,
    findByPolicyIds,
    toPolicyResponse,
    hasRuleWithoutInputs,
    getInputDetails,
    parseInputValues,
    evaluate,
    getCatalog,
    listOptions
  };
};
