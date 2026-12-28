import { useMemo } from "react";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_SUBJECT,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AutoApprovalConstraintValue,
  type TAutoApprovalCatalog,
  type TAutoApprovalInputDetails,
  type TAutoApprovalInputValue,
  type TAutoApprovalOption,
  type TAutoApprovalOutcome
} from "@app/hooks/api/approvalPolicies";
import {
  PamAccessRequestStatus,
  PamApproverType,
  PamNotificationEvent,
  SlackDirectMessageReadiness,
  type TPamApprovalConfig
} from "@app/hooks/api/pam";

import { createFixtureStore } from "../../fixture-store";
import { demoConnectionStore } from "../../integrations/demo";
import { accessRequestStore } from "../../pam/demo";
import { workflowIntegrations } from "../../project-integrations/demo";
import type { PamAccessApprovalsAdapter } from "./contract";

const JIRA_CONNECTION_ID = "c0000000-0000-4000-8000-000000000001";
const DEMO_FOLDER_ID = "f0000000-0000-4000-8000-000000000001";
const RECONNECT_SLACK_INTEGRATION_ID = "wf-slack-contractors";
const SLACK_UNMATCHED_USER_ID = "u-marcus";
const DEMO_GROUP_SIZE = 4;

const seededCatalog: TAutoApprovalCatalog = {
  apps: [AppConnection.Jira],
  fieldApps: [AppConnection.Jira, AppConnection.Linear],
  requesterApps: [],
  ai: {
    model: "claude-sonnet-4-5",
    contextApps: [AppConnection.Jira],
    contextConnections: [
      { id: JIRA_CONNECTION_ID, name: "jira-acme", app: AppConnection.Jira, tools: [] },
      {
        id: "c0000000-0000-4000-8000-000000000002",
        name: "jira-security",
        app: AppConnection.Jira,
        tools: []
      }
    ]
  },
  connections: [
    {
      id: JIRA_CONNECTION_ID,
      name: "jira-acme",
      app: AppConnection.Jira,
      subjects: [
        {
          id: "issue",
          label: "Jira issue",
          input: { label: "Jira issue", placeholder: "OPS-123" },
          constraints: [
            {
              id: "not-used-before",
              label: "has not been used before",
              value: AutoApprovalConstraintValue.None,
              hasOptions: false
            },
            {
              id: "assigned-to-requester",
              label: "is assigned to the requester",
              value: AutoApprovalConstraintValue.None,
              hasOptions: false
            },
            {
              id: "project-is",
              label: "is in project",
              value: AutoApprovalConstraintValue.One,
              hasOptions: true
            },
            {
              id: "status-in",
              label: "has status",
              value: AutoApprovalConstraintValue.Many,
              hasOptions: true
            }
          ]
        },
        {
          id: AUTO_APPROVAL_REQUESTER_SUBJECT,
          label: "Requester",
          input: null,
          constraints: [
            {
              id: "in-group",
              label: "is in Jira group",
              value: AutoApprovalConstraintValue.Many,
              hasOptions: true
            }
          ]
        }
      ]
    }
  ]
};

const linearIssueSubject: TAutoApprovalCatalog["connections"][number]["subjects"][number] = {
  id: "submitted-issue",
  label: "Linear issue",
  input: { label: "Linear issue", placeholder: "ENG-123 or a link to the issue" },
  constraints: [
    {
      id: "not-used-before",
      label: "has not been used before",
      value: AutoApprovalConstraintValue.None,
      hasOptions: false
    },
    {
      id: "assigned-to-requester",
      label: "is assigned to the requester",
      value: AutoApprovalConstraintValue.None,
      hasOptions: false
    },
    {
      id: "status",
      label: "has status",
      value: AutoApprovalConstraintValue.Many,
      hasOptions: true
    },
    { id: "team", label: "is in team", value: AutoApprovalConstraintValue.Many, hasOptions: true }
  ]
};

const createdConnectionSubjects: Partial<
  Record<AppConnection, TAutoApprovalCatalog["connections"][number]["subjects"]>
> = {
  [AppConnection.Jira]: seededCatalog.connections[0].subjects.filter(({ input }) => input),
  [AppConnection.Linear]: [linearIssueSubject]
};

const buildCatalog = (
  created: ReturnType<typeof demoConnectionStore.get>
): TAutoApprovalCatalog => ({
  ...seededCatalog,
  connections: [
    ...seededCatalog.connections,
    ...created.flatMap((connection) => {
      const subjects = createdConnectionSubjects[connection.app as AppConnection];
      if (!subjects || seededCatalog.connections.some(({ id }) => id === connection.id)) return [];
      return [{ id: connection.id, name: connection.name, app: connection.app, subjects }];
    })
  ]
});

const currentCatalog = () => buildCatalog(demoConnectionStore.get());

const OPTIONS: Record<string, TAutoApprovalOption[]> = {
  "project-is": [
    { value: "OPS", label: "Operations (OPS)" },
    { value: "SEC", label: "Security (SEC)" },
    { value: "INC", label: "Incidents (INC)" }
  ],
  team: [
    { value: "ENG", label: "Engineering (ENG)" },
    { value: "SEC", label: "Security (SEC)" }
  ],
  status: ["Todo", "In Progress", "In Review", "Done"].map((label) => ({ value: label, label })),
  "status-in": ["To Do", "In Progress", "In Review", "Done"].map((label) => ({
    value: label,
    label
  })),
  "in-group": ["on-call", "database-admins", "sre"].map((label) => ({ value: label, label }))
};

const emptyConfig: TPamApprovalConfig = {
  steps: [],
  notificationConfigs: [],
  breakGlassUsers: [],
  autoApproval: { inputs: [], rules: [] },
  emailApproversOnRequest: true,
  slackApprovers: { workflowIntegrationId: null, allowDecisions: false, integrationSlug: null }
};

const configStore = createFixtureStore<Record<string, TPamApprovalConfig>>({
  [DEMO_FOLDER_ID]: {
    steps: [
      {
        approvers: [
          { type: PamApproverType.User, id: "u-sarah" },
          { type: PamApproverType.Group, id: "g-platform" }
        ]
      }
    ],
    notificationConfigs: [
      {
        id: "nc-1",
        integration: "slack",
        integrationSlug: "acme-slack",
        workflowIntegrationId: "wi-1",
        channels: [{ id: "ch-1", name: "pam-access" }],
        events: [PamNotificationEvent.AccessRequested, PamNotificationEvent.AccessRequestBypassed]
      }
    ],
    breakGlassUsers: [{ type: PamApproverType.User, id: "u-marcus" }],
    emailApproversOnRequest: true,
    slackApprovers: { workflowIntegrationId: null, allowDecisions: false, integrationSlug: null },
    autoApproval: {
      inputs: [{ id: "in-1", connectionId: JIRA_CONNECTION_ID, subject: "issue" }],
      rules: [
        {
          id: "rule-1",
          name: "On-call incident",
          conditions: [
            {
              id: "cond-1",
              connectionId: JIRA_CONNECTION_ID,
              subject: "issue",
              constraint: "not-used-before",
              values: [],
              prompt: null,
              contextConnectionIds: []
            },
            {
              id: "cond-2",
              connectionId: JIRA_CONNECTION_ID,
              subject: "issue",
              constraint: "assigned-to-requester",
              values: [],
              prompt: null,
              contextConnectionIds: []
            },
            {
              id: "cond-3",
              connectionId: JIRA_CONNECTION_ID,
              subject: "issue",
              constraint: "project-is",
              values: ["INC"],
              prompt: null,
              contextConnectionIds: []
            },
            {
              id: "cond-4",
              connectionId: null,
              subject: AUTO_APPROVAL_AI_SUBJECT,
              constraint: AUTO_APPROVAL_AI_CONSTRAINT,
              values: [],
              prompt:
                "Approve if the linked ticket is an open incident and the account matches the affected service.",
              contextConnectionIds: [JIRA_CONNECTION_ID]
            }
          ]
        }
      ]
    }
  }
});

const subjectOf = (connectionId: string, subject: string) => {
  const connection = currentCatalog().connections.find(({ id }) => id === connectionId);
  return { connection, entry: connection?.subjects.find(({ id }) => id === subject) };
};

const inputsFor = (config: TPamApprovalConfig | undefined): TAutoApprovalInputDetails[] =>
  (config?.autoApproval?.inputs ?? []).flatMap(({ connectionId, subject }) => {
    const { connection, entry } = subjectOf(connectionId, subject);
    if (!connection || !entry?.input) return [];
    return [{ connectionId, connectionName: connection.name, subject, ...entry.input }];
  });

export const useDemoAutoApprovalInputs = (folderId: string | undefined) => {
  const configs = configStore.use();
  return folderId ? inputsFor(configs[folderId]) : [];
};

const conditionPasses = (
  condition: { connectionId: string | null; subject: string; constraint: string; values: string[] },
  submitted: TAutoApprovalInputValue[]
) => {
  if (
    condition.subject === AUTO_APPROVAL_REQUESTER_SUBJECT ||
    condition.subject === AUTO_APPROVAL_AI_SUBJECT
  )
    return true;
  if (!condition.connectionId) return false;
  const value = submitted.find(
    ({ connectionId, subject }) =>
      connectionId === condition.connectionId && subject === condition.subject
  )?.value;
  if (!value) return false;
  if (condition.constraint === "project-is")
    return condition.values.some((project) => value.toUpperCase().startsWith(`${project}-`));
  if (condition.constraint === "not-used-before")
    return !accessRequestStore
      .get()
      .some((request) => request.autoApproval?.inputs.some((input) => input.value === value));
  return true;
};

export const evaluateDemoAutoApproval = (
  folderId: string,
  submitted: TAutoApprovalInputValue[]
): TAutoApprovalOutcome | null => {
  const config = configStore.get()[folderId];
  const rules = config?.autoApproval?.rules ?? [];
  if (!rules.length || !submitted.length) return null;
  const evaluated = rules.map((rule) => {
    const conditions = rule.conditions.map((condition) => {
      const passed = conditionPasses(condition, submitted);
      const { entry } = condition.connectionId
        ? subjectOf(condition.connectionId, condition.subject)
        : { entry: undefined };
      const constraint = entry?.constraints.find(({ id }) => id === condition.constraint);
      return {
        id: condition.id,
        description:
          condition.subject === AUTO_APPROVAL_AI_SUBJECT
            ? "AI approves the request"
            : `${entry?.label ?? condition.subject} ${constraint?.label ?? condition.constraint}`,
        passed,
        reason: passed ? null : "The submitted value did not match"
      };
    });
    return {
      id: rule.id,
      name: rule.name,
      passed: conditions.every(({ passed }) => passed),
      conditions
    };
  });
  const approvedBy = evaluated.find(({ passed }) => passed);
  return {
    approvedAt: approvedBy ? new Date().toISOString() : null,
    approvedByRuleId: approvedBy?.id ?? null,
    inputs: submitted.map(({ connectionId, subject, value }) => ({
      label: subjectOf(connectionId, subject).entry?.input?.label ?? subject,
      value,
      url: null
    })),
    rules: evaluated
  };
};

export const pamAccessApprovalsDemo: PamAccessApprovalsAdapter = {
  useApprovalConfig: (folderId) => {
    const configs = configStore.use();
    return {
      data: folderId ? (configs[folderId] ?? emptyConfig) : undefined,
      isPending: false,
      error: null
    };
  },
  useSetApprovalConfig: () => ({
    isPending: false,
    mutateAsync: async ({
      folderId,
      steps,
      breakGlassUsers,
      notificationConfigs,
      autoApproval,
      emailApproversOnRequest,
      slackApprovers
    }) => {
      configStore.update((all) => {
        const current = all[folderId] ?? emptyConfig;
        return {
          ...all,
          [folderId]: {
            steps,
            breakGlassUsers: breakGlassUsers ?? current.breakGlassUsers,
            emailApproversOnRequest: emailApproversOnRequest ?? current.emailApproversOnRequest,
            slackApprovers: slackApprovers
              ? {
                  ...slackApprovers,
                  integrationSlug:
                    workflowIntegrations.find(
                      ({ id }) => id === slackApprovers.workflowIntegrationId
                    )?.slug ?? null
                }
              : current.slackApprovers,
            notificationConfigs: notificationConfigs
              ? current.notificationConfigs.filter((saved) =>
                  notificationConfigs.some(
                    (kept) => kept.workflowIntegrationId === saved.workflowIntegrationId
                  )
                )
              : current.notificationConfigs,
            autoApproval: autoApproval
              ? {
                  inputs: autoApproval.inputs.map((input, index) => ({
                    ...input,
                    id: `in-${index}`
                  })),
                  rules: autoApproval.rules.map((rule, index) => ({
                    id: `rule-${index}`,
                    name: rule.name,
                    conditions: rule.conditions.map((condition, position) => ({
                      ...condition,
                      id: `cond-${index}-${position}`,
                      prompt: condition.prompt ?? null,
                      contextConnectionIds: condition.contextConnectionIds ?? []
                    }))
                  }))
                }
              : current.autoApproval
          }
        };
      });
      return {};
    }
  }),
  useSlackApproverMatches: ({ workflowIntegrationId, approvers }) => ({
    data: workflowIntegrationId
      ? {
          readiness:
            workflowIntegrationId === RECONNECT_SLACK_INTEGRATION_ID
              ? SlackDirectMessageReadiness.NeedsReconnect
              : SlackDirectMessageReadiness.Ready,
          approvers: approvers.map(({ type, id }) => {
            const total = type === PamApproverType.Group ? DEMO_GROUP_SIZE : 1;
            const matched =
              type === PamApproverType.Group ? total - 1 : Number(id !== SLACK_UNMATCHED_USER_ID);
            return { type, id, matched, total, checked: true, slackHandle: null };
          })
        }
      : undefined,
    isPending: false,
    error: null
  }),
  fetchSlackReinstallUrl: async () => "",
  useFolderAccessRequests: (params) => {
    const all = accessRequestStore.use();
    const matching = all.filter(
      (request) =>
        request.requestData?.requestData.folderId === params?.folderId &&
        (!params?.status || request.status === params.status)
    );
    const offset = params?.offset ?? 0;
    return {
      data: {
        requests: matching.slice(offset, offset + (params?.limit ?? matching.length)),
        totalCount: matching.length
      },
      isPending: false,
      error: null
    };
  },
  useAutoApprovalCatalog: () => {
    const connections = demoConnectionStore.use();
    const data = useMemo(() => buildCatalog(connections), [connections]);
    return { data, isPending: false, error: null, refetch: async () => currentCatalog() };
  },
  useAutoApprovalOptions: (params, enabled) => {
    const search = params.search?.toLowerCase() ?? "";
    return {
      data: enabled
        ? (OPTIONS[params.constraint] ?? []).filter(({ label }) =>
            label.toLowerCase().includes(search)
          )
        : [],
      isPending: false,
      error: null
    };
  },
  usePendingApprovalCount: (enabled) => {
    const all = accessRequestStore.use();
    return {
      data: enabled
        ? all.filter(({ status }) => status === PamAccessRequestStatus.Pending).length
        : undefined,
      isPending: false,
      error: null
    };
  }
};
