import { Actor, type TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import type {
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import {
  AI_CONTEXT_APPS,
  APP_CONNECTION_NAME_MAP,
  AppConnectionProvider,
  buildAppConnectionAiTools,
  listAppConnectionAiTools,
  TAppConnection,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";
import type { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import type { TAiJudgeResult } from "@app/services/ai/ai-types";

import { AutoApprovalConfig } from "../../models/auto-approval-config";
import {
  isRequesterCheck,
  parseRequesterCheckValue,
  REQUESTER_CHECKS,
  toRequesterCheckValue,
  TRequesterCheckFacts
} from "../../models/auto-approval-requester-checks";
import {
  evaluateAutoApprovalRules,
  filterAvailableAutoApprovalApps,
  getAutoApprovalSubjectKey,
  getAvailableAutoApprovalConstraints,
  isAiCondition,
  isAutoApprovalAiAvailable,
  isAutoApprovalConstraintAvailable,
  isDevicePostureCondition,
  TAiConditionResult,
  TResolvedAutoApprovalSubject
} from "../../models/auto-approval-rules";
import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_CONSTRAINT_LABEL,
  AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
  AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT_LABEL,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT_LABEL,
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
  TAutoApprovalOption,
  TAutoApprovalPolicyResponse,
  TAutoApprovalProviderDeps,
  TAutoApprovalProviderRegistry,
  TParsedAutoApprovalInput,
  TStoredAutoApproval
} from "../../models/auto-approval-types";
import { ApprovalPolicyType, ApproverType } from "../../models/enums";
import { TApprovalsLegacyPorts, TApprovalsStores, TAutoApprovalConfigStore } from "../dependencies";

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
  registry: TAutoApprovalProviderRegistry,
  app: AppConnectionProvider,
  policyType: ApprovalPolicyType,
  availability?: TAutoApprovalAvailability
) => {
  const provider = registry[app];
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
          reject(new RuleViolationError({ message }));
          controller.abort();
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const getAppName = (app: string) => APP_CONNECTION_NAME_MAP[app as keyof typeof APP_CONNECTION_NAME_MAP] ?? app;

export type TAutoApprovalInputDetails = {
  connectionId: string;
  connectionName: string;
  subject: string;
  label: string;
  placeholder: string;
};

export type TAutoApprovalCatalogConstraint = {
  id: string;
  label: string;
  value: AutoApprovalConstraintValue;
  hasOptions: boolean;
  requires: { constraint: string; name: string; reason: string }[];
};

export type TAutoApprovalCatalog = {
  apps: AppConnectionProvider[];
  fieldApps: AppConnectionProvider[];
  requesterApps: AppConnectionProvider[];
  ai: {
    model: string | null;
    contextApps: AppConnectionProvider[];
    contextConnections: {
      id: string;
      name: string;
      app: AppConnectionProvider;
      tools: { name: string; description: string }[];
    }[];
  };
  connections: {
    id: string;
    name: string;
    app: AppConnectionProvider;
    subjects: {
      id: string;
      label: string;
      input: { label: string; placeholder: string } | null;
      constraints: TAutoApprovalCatalogConstraint[];
    }[];
  }[];
};

// A policy's auto-approval rules read and written in the caller's transaction.
export type TAutoApprovalTransaction = {
  findByPolicyIds(policyIds: string[]): Promise<Map<string, TStoredAutoApproval>>;
  // Replaces the policy's request form fields and rules. Pass a config validateConfig returned.
  replaceConfig(policyId: string, config: TAutoApprovalConfig): Promise<void>;
};

// The auto-approval engine: a policy's rules, the request form fields they read, and their evaluation against the
// services those fields link to.
export type TAutoApprovalService = {
  // Leaving availability out allows every provider and condition in the registry.
  validateConfig(input: {
    projectId: string;
    config: TAutoApprovalConfig;
    actor: TActorContext;
    policyType: ApprovalPolicyType;
    availability?: TAutoApprovalAvailability;
  }): Promise<TAutoApprovalConfig>;
  // Reads the replica. Only policies with stored inputs or rules are in the map.
  findByPolicyIds(policyIds: string[]): Promise<Map<string, TStoredAutoApproval>>;
  within(tx: TTransaction): TAutoApprovalTransaction;
  toPolicyResponse(stored?: TStoredAutoApproval): TAutoApprovalPolicyResponse;
  hasRuleWithoutInputs(stored?: TStoredAutoApproval): boolean;
  areInputsRequiredTogether(stored?: TStoredAutoApproval): boolean;
  getInputDetails(stored: TStoredAutoApproval | undefined): Promise<TAutoApprovalInputDetails[]>;
  parseInputValues(input: {
    stored: TStoredAutoApproval | undefined;
    values: TAutoApprovalInputValue[];
    orgId: string;
    projectId: string;
  }): Promise<TParsedAutoApprovalInput[]>;
  // Calls the linked services and the AI judge, so callers must not hold a transaction open around it.
  evaluate(input: {
    stored: TStoredAutoApproval;
    parsedInputs: TParsedAutoApprovalInput[];
    isRecordUsed: (record: {
      connectionId: string;
      subject: string;
      stableId: string;
      recordId: string;
    }) => Promise<boolean>;
    orgId: string;
    projectId: string;
    requesterId: string;
    ctx: TAutoApprovalContext;
    readFrom?: ReadFrom;
  }): Promise<TAutoApprovalEvidence>;
  getCatalog(input: {
    projectId: string;
    actor: TActorContext;
    policyType: ApprovalPolicyType;
    availability?: TAutoApprovalAvailability;
  }): Promise<TAutoApprovalCatalog>;
  listOptions(input: {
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
  }): Promise<{ options: TAutoApprovalOption[] }>;
};

const toStored = (configs: Map<string, AutoApprovalConfig>) =>
  new Map(
    [...configs].map(([policyId, config]): [string, TStoredAutoApproval] => {
      const { inputs, rules } = config.toJSON();
      return [policyId, { inputs, rules }];
    })
  );

export class AutoApprovalService implements TAutoApprovalService {
  private readonly providerDeps: TAutoApprovalProviderDeps;

  private readonly apps: AppConnectionProvider[];

  // Apps that add a request form field, and apps whose rules check the requester
  private readonly fieldApps: AppConnectionProvider[];

  private readonly requesterApps: AppConnectionProvider[];

  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: { autoApprovalConfigStore: TAutoApprovalConfigStore },
    private readonly connectionAccessService: Pick<
      TConnectionAccessService,
      "findById" | "findByIds" | "connectForProject" | "listAvailable" | "reveal"
    >,
    private readonly groupService: Pick<TGroupService, "findGroupsByIds">,
    private readonly groupMemberService: Pick<TGroupMemberService, "findMembers">,
    private readonly membershipService: Pick<TMembershipService, "findProjectMemberIds">,
    private readonly userService: Pick<TUserService, "findUser">,
    gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
    gatewayRoutingService: Pick<TGatewayRoutingService, "runWithPoolFailover">,
    private readonly registry: TAutoApprovalProviderRegistry,
    // The AI judge and the device posture judge, registered after construction
    private readonly legacyPorts: { get(): Pick<TApprovalsLegacyPorts, "aiJudge" | "devicePostureJudge"> }
  ) {
    this.providerDeps = { gatewayConnectionService, gatewayRoutingService };
    this.apps = Object.keys(registry) as AppConnectionProvider[];
    const offersSubject = (app: AppConnectionProvider, isField: boolean) =>
      Object.values(registry[app]?.subjects ?? {}).some((subject) => Boolean(subject.input) === isField);
    this.fieldApps = this.apps.filter((app) => offersSubject(app, true));
    this.requesterApps = this.apps.filter((app) => offersSubject(app, false));
  }

  private provider(app: string) {
    return this.registry[app as AppConnectionProvider];
  }

  private aiJudge() {
    return this.legacyPorts.get().aiJudge;
  }

  private async loadConnection({
    connectionId,
    orgId,
    projectId,
    readFrom
  }: {
    connectionId: string;
    orgId: string;
    projectId: string;
    readFrom?: ReadFrom;
  }): Promise<TAppConnection | null> {
    const readOptions = readFrom ? { readFrom } : undefined;
    const summary = await this.connectionAccessService.findById(connectionId, readOptions);
    if (!summary || summary.orgId !== orgId || (summary.projectId && summary.projectId !== projectId)) {
      return null;
    }
    return this.connectionAccessService.reveal(connectionId, readOptions);
  }

  private async resolveRequesterChecks({
    projectId,
    requesterId,
    conditions,
    readFrom
  }: {
    projectId: string;
    requesterId: string;
    conditions: { values: string[] }[];
    readFrom?: ReadFrom;
  }): Promise<{ facts: TRequesterCheckFacts | null; error: string | null }> {
    const named = conditions.flatMap((condition) =>
      condition.values.flatMap((value) => parseRequesterCheckValue(value) ?? [])
    );
    const idsOf = (type: ApproverType) => [
      ...new Set(named.filter((value) => value.type === type).map(({ id }) => id))
    ];
    const userIds = idsOf(ApproverType.User);
    const groupIds = idsOf(ApproverType.Group);
    const options = readFrom ? { readFrom } : undefined;

    try {
      const [users, groups, requesterInGroup, inProject] = await Promise.all([
        Promise.all(userIds.map((userId) => this.userService.findUser(userId, options))),
        groupIds.length ? this.groupService.findGroupsByIds({ ids: groupIds }, options) : [],
        Promise.all(
          groupIds.map(
            async (groupId) =>
              (await this.groupMemberService.findMembers({ groupId, actors: [Actor.user(requesterId)] }, options))
                .length > 0
          )
        ),
        groupIds.length
          ? this.membershipService.findProjectMemberIds({ projectId, userIds: [], groupIds }, options)
          : null
      ]);

      return {
        facts: {
          userId: requesterId,
          // A named group counts only while it's a member of the project
          groupIds: groupIds.filter((groupId, index) => requesterInGroup[index] && inProject?.groupIds.has(groupId)),
          names: Object.fromEntries([
            ...users.flatMap((user): [string, string][] =>
              user
                ? [
                    [
                      toRequesterCheckValue(ApproverType.User, user.id),
                      [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email || user.username
                    ]
                  ]
                : []
            ),
            ...groups.map((group): [string, string] => [
              toRequesterCheckValue(ApproverType.Group, group.id),
              group.name
            ])
          ])
        },
        error: null
      };
    } catch (error) {
      logger.error(
        error,
        `Auto-approval requester check lookup failed [requesterId=${requesterId}] [projectId=${projectId}]`
      );
      return { facts: null, error: "Couldn't look up the requester's groups in Infisical" };
    }
  }

  async validateConfig({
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
  }): Promise<TAutoApprovalConfig> {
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
          throw new RuleViolationError({
            message: `Rule '${rule.name.trim()}' has an AI check, which can't be used for auto-approval on this type of policy. Remove the AI check.`
          });
        }
      });
    }

    if (
      config.rules.some((rule) => rule.conditions.some(isAiCondition)) &&
      !(await this.aiJudge().getOrgAiModel(actor.org.id))
    ) {
      throw new RuleViolationError({
        message:
          "AI is turned off for this organization, so rules with an AI check can't be saved. Remove the AI checks, or ask an organization admin to set up AI features under Organization Settings > General."
      });
    }

    for await (const connectionId of contextConnectionIds) {
      await this.connectionAccessService.connectForProject(AI_CONTEXT_APPS, { connectionId, projectId }, actor);
    }

    const appByConnectionId = new Map<string, { app: string; name: string }>();
    for await (const connectionId of connectionIds) {
      const connection = await this.connectionAccessService.connectForProject(
        this.apps,
        { connectionId, projectId },
        actor
      );
      appByConnectionId.set(connectionId, { app: connection.app, name: connection.name });
    }

    const getSubject = (connectionId: string, subjectId: string) => {
      const connection = appByConnectionId.get(connectionId);
      const subject = connection ? this.provider(connection.app)?.subjects[subjectId] : undefined;
      return { connection, subject };
    };

    const inputKeys = new Set<string>();
    config.inputs.forEach((input) => {
      const key = `${input.connectionId}:${input.subject}`;
      const { connection, subject } = getSubject(input.connectionId, input.subject);

      if (!subject?.input) {
        throw new RuleViolationError({
          message: `${getAppName(connection?.app ?? "")} connection '${connection?.name ?? input.connectionId}' has no '${input.subject}' to ask requesters for`
        });
      }
      if (availability && !getAvailableAutoApprovalConstraints(availability, connection?.app ?? "", input.subject)) {
        throw new RuleViolationError({
          message: `The ${subject.input.label} field from ${getAppName(connection?.app ?? "")} connection '${connection?.name ?? input.connectionId}' can't be used for auto-approval on this type of policy`
        });
      }
      if (inputKeys.has(key)) {
        throw new RuleViolationError({
          message: `The ${subject.input.label} field from '${connection?.name}' is added more than once`
        });
      }
      inputKeys.add(key);
    });

    // A request reads every rule's values for a check together, so a cap on them applies to the whole policy
    const valuesByCheck = new Map<string, Set<string>>();
    // The users and groups the requester checks name, each with a rule naming it for the error
    const ruleByUserId = new Map<string, string>();
    const ruleByGroupId = new Map<string, string>();
    const rules = config.rules.map((rule) => {
      const name = rule.name.trim();
      const connectionIdByKind = new Map<string, string>();

      if (rule.conditions.filter(isDevicePostureCondition).length > 1) {
        throw new RuleViolationError({ message: `Rule '${name}' has more than one device posture check` });
      }

      if (rule.conditions.filter(isAiCondition).length > 1) {
        throw new RuleViolationError({
          message: `Rule '${name}' has more than one AI check. Combine their instructions into one.`
        });
      }

      const conditions = rule.conditions.map((condition) => {
        if (isAiCondition(condition)) {
          const check = `AI ${AUTO_APPROVAL_AI_CONSTRAINT_LABEL}`;
          if (condition.connectionId) {
            throw new RuleViolationError({
              message: `Rule '${name}': '${check}' doesn't take a connection. Add connections it can read from as context instead.`
            });
          }
          if (condition.constraint !== AUTO_APPROVAL_AI_CONSTRAINT) {
            throw new RuleViolationError({
              message: `Rule '${name}' uses '${condition.constraint}', which is not a check on AI. Use: ${AUTO_APPROVAL_AI_CONSTRAINT}`
            });
          }
          if (condition.values.length) {
            throw new RuleViolationError({ message: `Rule '${name}': '${check}' takes no values` });
          }
          const prompt = condition.prompt?.trim();
          if (!prompt) {
            throw new RuleViolationError({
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
          throw new RuleViolationError({
            message: `Rule '${name}': only AI checks take instructions and context connections`
          });
        }

        if (isDevicePostureCondition(condition)) {
          const check = `${AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT_LABEL} ${AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT_LABEL}`;
          // An availability list has no device entry, so a product that passes one can never supply ctx.device
          if (availability) {
            throw new RuleViolationError({
              message: `Rule '${name}': '${check}' can't be used for auto-approval on this type of policy`
            });
          }
          if (condition.connectionId || condition.values.length) {
            throw new RuleViolationError({
              message: `Rule '${name}': '${check}' takes no connection or values. It uses the account template's device posture checks.`
            });
          }
          if (condition.constraint !== AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT) {
            throw new RuleViolationError({
              message: `Rule '${name}' uses '${condition.constraint}', which is not a device check. Use: ${AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT}`
            });
          }
          return { ...condition, connectionId: null, values: [], prompt: null, contextConnectionIds: [] };
        }

        if (isRequesterCheck(condition)) {
          const constraint = Object.hasOwn(REQUESTER_CHECKS.constraints, condition.constraint)
            ? REQUESTER_CHECKS.constraints[condition.constraint]
            : undefined;
          if (!constraint) {
            throw new RuleViolationError({
              message: `Rule '${name}' uses '${condition.constraint}', which is not a check on the requester's Infisical user or groups. Use one of: ${Object.keys(
                REQUESTER_CHECKS.constraints
              ).join(", ")}`
            });
          }

          const values = [...new Set(condition.values.map((value) => value.trim()).filter(Boolean))];
          const check = `${REQUESTER_CHECKS.label} ${constraint.label}`;
          if (availability && !availability.requesterCheck.includes(condition.constraint)) {
            throw new RuleViolationError({
              message: `Rule '${name}': '${check}' can't be used for auto-approval on this type of policy`
            });
          }
          if (!values.length) {
            throw new RuleViolationError({ message: `Rule '${name}': '${check}' needs at least one value` });
          }

          values.forEach((value) => {
            const named = parseRequesterCheckValue(value);
            if (!named) {
              throw new RuleViolationError({
                message: `Rule '${name}': '${check}' takes users as 'user:<id>' and groups as 'group:<id>', and '${value}' is neither`
              });
            }
            (named.type === ApproverType.User ? ruleByUserId : ruleByGroupId).set(named.id, name);
          });

          return { ...condition, connectionId: null, values, prompt: null, contextConnectionIds: [] };
        }

        if (!condition.connectionId) {
          throw new RuleViolationError({
            message: `Rule '${name}' checks '${condition.subject}' without saying which connection to read it from`
          });
        }

        const isRequester = condition.subject === AUTO_APPROVAL_REQUESTER_SUBJECT;
        const { connection, subject } = getSubject(condition.connectionId, condition.subject);
        const connectionName = connection?.name ?? condition.connectionId;

        if (!subject || (isRequester ? subject.input !== null : subject.input === null)) {
          throw new RuleViolationError({
            message: `Rule '${name}' checks '${condition.subject}', which ${getAppName(connection?.app ?? "")} connection '${connectionName}' does not offer`
          });
        }
        if (!isRequester && !inputKeys.has(`${condition.connectionId}:${condition.subject}`)) {
          throw new RuleViolationError({
            message: `Rule '${name}' checks the ${subject.label} from '${connectionName}'. Add it to the request form fields first.`
          });
        }

        const kind = `${connection?.app}:${condition.subject}`;
        const otherConnectionId = connectionIdByKind.get(kind);
        if (otherConnectionId && otherConnectionId !== condition.connectionId) {
          throw new RuleViolationError({
            message: `Rule '${name}' checks the ${subject.label} from both '${appByConnectionId.get(otherConnectionId)?.name ?? otherConnectionId}' and '${connectionName}'. A rule can only check the ${subject.label} from one connection.`
          });
        }
        connectionIdByKind.set(kind, condition.connectionId);

        const constraint = getConstraintDefinition(subject, condition.constraint);
        if (!constraint) {
          throw new RuleViolationError({
            message: `Rule '${name}' uses '${condition.constraint}', which is not a check on the ${subject.label}. Use one of: ${Object.keys(
              subject.constraints
            ).join(", ")}`
          });
        }

        const values = [...new Set(condition.values.map((value) => value.trim()).filter(Boolean))];
        const check = `${subject.label} ${constraint.label}`;

        if (!isOfferedToPolicyType(constraint, policyType)) {
          throw new RuleViolationError({
            message: `Rule '${name}': '${check}' from ${getAppName(connection?.app ?? "")} can't be used for auto-approval on this type of policy`
          });
        }

        if (availability) {
          const available =
            getAvailableAutoApprovalConstraints(availability, connection?.app ?? "", condition.subject) ?? [];
          if (!available.includes(condition.constraint)) {
            const appName = getAppName(connection?.app ?? "");
            throw new RuleViolationError({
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
          throw new RuleViolationError({
            message: `Rule '${name}': '${check}' also needs '${subject.label} ${requiredLabel}' in the same rule. Without it, the check ${missing.reason}.`
          });
        }

        if (constraint.value === AutoApprovalConstraintValue.None && values.length) {
          throw new RuleViolationError({ message: `Rule '${name}': '${check}' takes no values` });
        }
        if (constraint.value === AutoApprovalConstraintValue.One && values.length !== 1) {
          throw new RuleViolationError({
            message: `Rule '${name}': '${check}' takes exactly one value`
          });
        }
        if (constraint.value === AutoApprovalConstraintValue.Many && values.length === 0) {
          throw new RuleViolationError({
            message: `Rule '${name}': '${check}' needs at least one value`
          });
        }

        if (constraint.maxValues) {
          const checkKey = `${condition.connectionId}:${condition.subject}:${condition.constraint}`;
          const checkValues = new Set([...(valuesByCheck.get(checkKey) ?? []), ...values]);
          if (checkValues.size > constraint.maxValues) {
            throw new RuleViolationError({
              message: `The rules give '${check}' from '${connectionName}' ${checkValues.size} different values. A policy can give it at most ${constraint.maxValues} across all of its rules.`
            });
          }
          valuesByCheck.set(checkKey, checkValues);
        }

        return { ...condition, values, prompt: null, contextConnectionIds: [] };
      });

      return { name, conditions };
    });

    if (ruleByUserId.size || ruleByGroupId.size) {
      const members = await this.membershipService.findProjectMemberIds({
        projectId,
        userIds: [...ruleByUserId.keys()],
        groupIds: [...ruleByGroupId.keys()]
      });
      const missingUser = [...ruleByUserId].find(([userId]) => !members.userIds.has(userId));
      if (missingUser) {
        throw new RuleViolationError({
          message: `Rule '${missingUser[1]}' checks for user '${missingUser[0]}', who isn't a member of the policy's project`
        });
      }
      const missingGroup = [...ruleByGroupId].find(([groupId]) => !members.groupIds.has(groupId));
      if (missingGroup) {
        throw new RuleViolationError({
          message: `Rule '${missingGroup[1]}' checks for group '${missingGroup[0]}', which isn't a member of the policy's project`
        });
      }
    }

    return { inputs: config.inputs, rules };
  }

  async findByPolicyIds(policyIds: string[]): Promise<Map<string, TStoredAutoApproval>> {
    return toStored(await this.stores.autoApprovalConfigStore.findByPolicyIds(policyIds));
  }

  within(tx: TTransaction): TAutoApprovalTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      findByPolicyIds: (policyIds) =>
        runner.run(async ({ stores }) => toStored(await stores.autoApprovalConfigStore.findByPolicyIds(policyIds))),
      replaceConfig: (policyId, config) =>
        runner.run(({ stores }) => stores.autoApprovalConfigStore.replace(policyId, config))
    };
  }

  // eslint-disable-next-line class-methods-use-this
  toPolicyResponse(stored?: TStoredAutoApproval): TAutoApprovalPolicyResponse {
    return {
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
    };
  }

  // eslint-disable-next-line class-methods-use-this
  hasRuleWithoutInputs(stored?: TStoredAutoApproval): boolean {
    return Boolean(
      stored?.rules.some(
        (rule) => rule.conditions.length > 0 && rule.conditions.every((condition) => !condition.inputId)
      )
    );
  }

  // True when a requester has to fill in every request form field, because each rule that reads one reads all of them
  // eslint-disable-next-line class-methods-use-this
  areInputsRequiredTogether(stored?: TStoredAutoApproval) {
    if (!stored?.inputs.length) return false;
    const inputRules = stored.rules
      .map((rule) => new Set(rule.conditions.flatMap((condition) => (condition.inputId ? [condition.inputId] : []))))
      .filter((inputIds) => inputIds.size > 0);
    return (
      inputRules.length > 0 && inputRules.every((inputIds) => stored.inputs.every((input) => inputIds.has(input.id)))
    );
  }

  // The inputs a request form shows for a policy, labelled by the provider
  async getInputDetails(stored: TStoredAutoApproval | undefined) {
    if (!stored?.inputs.length) return [];

    const connections = await this.connectionAccessService.findByIds(stored.inputs.map((input) => input.connectionId));
    const connectionById = new Map(connections.map((connection) => [connection.id, connection]));

    return stored.inputs.flatMap((input) => {
      const connection = connectionById.get(input.connectionId);
      const definition = connection ? this.provider(connection.app)?.subjects[input.subject]?.input : undefined;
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
  }

  // Rejects a malformed value up front with the provider's format message, before anything is created
  async parseInputValues({
    stored,
    values,
    orgId,
    projectId
  }: {
    stored: TStoredAutoApproval | undefined;
    values: TAutoApprovalInputValue[];
    orgId: string;
    projectId: string;
  }): Promise<TParsedAutoApprovalInput[]> {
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
        throw new RuleViolationError({
          message: `This approval policy doesn't ask for '${entry.subject}' from connection '${entry.connectionId}'`
        });
      }
      if (seen.has(key)) {
        throw new RuleViolationError({
          message: `'${entry.subject}' from connection '${entry.connectionId}' was provided more than once`
        });
      }
      seen.add(key);

      const connection = await this.loadConnection({ connectionId: entry.connectionId, orgId, projectId });
      const definition = connection ? this.provider(connection.app)?.subjects[entry.subject]?.input : null;
      if (!connection || !definition) {
        throw new RuleViolationError({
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
  }

  // Network calls happen here, so callers must not hold a transaction open around it
  async evaluate({
    stored,
    parsedInputs,
    isRecordUsed,
    orgId,
    projectId,
    requesterId,
    ctx,
    readFrom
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
    // The requesting user, whom the requester checks look up
    requesterId: string;
    ctx: TAutoApprovalContext;
    // Primary when the caller must see what it just wrote
    readFrom?: ReadFrom;
  }): Promise<TAutoApprovalEvidence> {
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
        connection = this.loadConnection({ connectionId, orgId, projectId, readFrom }).catch((error) => {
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
          const definition = connection ? (this.provider(connection.app)?.subjects[target.subject] ?? null) : null;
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
                  { ...this.providerDeps, signal }
                ),
              RESOLVE_TIMEOUT_MS,
              `${getAppName(connection.app)} didn't respond in time`
            );
          } catch (error) {
            if (!isBadRequestError(error)) {
              logger.error(error, `Auto-approval subject resolution failed [connectionId=${target.connectionId}]`);
            }
            return [
              key,
              {
                ...target,
                label,
                definition,
                facts: null,
                error: isBadRequestError(error) ? error.message : `Couldn't reach ${getAppName(connection.app)}`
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
        ...(await this.resolveRequesterChecks({ projectId, requesterId, conditions: requesterChecks, readFrom }))
      });
    }
    if (ctx.device && stored.rules.some((rule) => rule.conditions.some(isDevicePostureCondition))) {
      resolved.set(AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT, {
        connectionId: null,
        subject: AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
        inputId: null,
        label: AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT_LABEL,
        definition: null,
        facts: {
          verificationId: ctx.device.verificationId,
          serialNumber: ctx.device.serialNumber,
          providers: ctx.device.facts
        },
        error: null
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
        Boolean(connection && AI_CONTEXT_APPS.includes(connection.app as AppConnectionProvider))
      );

      const inputs = await Promise.all(
        parsedInputs.map(async (input) => ({
          label: input.label,
          value: input.id,
          connectionName: (await loadConnection(input.connectionId))?.name ?? null
        }))
      );

      return this.aiJudge().runJudge({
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
          this.providerDeps
        ),
        deadline: aiDeadline
      });
    };

    const judgeDevice = this.legacyPorts.get().devicePostureJudge;
    const deterministic = evaluateAutoApprovalRules(stored.rules, resolved, ctx, judgeDevice);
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

    const { rules, approvedByRuleId } = evaluateAutoApprovalRules(stored.rules, resolved, ctx, judgeDevice, aiResults);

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
  }

  async getCatalog({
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
  }) {
    // Someone who manages a policy without rights to the project's own connections still sees the org's
    const listConnections = async (app: AppConnectionProvider) => {
      try {
        return await this.connectionAccessService.listAvailable(app, actor, projectId);
      } catch (error) {
        if (error instanceof PermissionDeniedError && error.denial) {
          return this.connectionAccessService.listAvailable(app, actor);
        }
        throw error;
      }
    };

    const apps = [...new Set([...this.apps, ...AI_CONTEXT_APPS])];
    const [listed, aiModel] = await Promise.all([
      Promise.all(apps.map(async (app) => [app, await listConnections(app)] as const)),
      this.aiJudge().getOrgAiModel(actor.org.id)
    ]);
    const connectionsByApp = new Map(listed);

    return {
      apps: filterAvailableAutoApprovalApps(this.apps, availability),
      fieldApps: filterAvailableAutoApprovalApps(this.fieldApps, availability),
      requesterApps: filterAvailableAutoApprovalApps(this.requesterApps, availability),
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
      connections: filterAvailableAutoApprovalApps(this.apps, availability)
        .flatMap((app) => connectionsByApp.get(app) ?? [])
        .flatMap((connection) => {
          const subjects = getCatalogSubjects(this.registry, connection.app, policyType, availability);
          return subjects.length ? [{ id: connection.id, name: connection.name, app: connection.app, subjects }] : [];
        })
    };
  }

  async listOptions({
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
  }) {
    const connection = await this.connectionAccessService.connectForProject(
      this.apps,
      { connectionId, projectId },
      actor
    );

    const constraint = this.provider(connection.app)?.subjects[subjectId]?.constraints[constraintId];
    if (!constraint) {
      throw new RuleViolationError({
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
        this.providerDeps
      )
    };
  }
}
