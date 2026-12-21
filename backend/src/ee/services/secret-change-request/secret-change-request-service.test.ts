import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { ProjectMembershipRole } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { EventType, SecretApprovalEvent } from "@app/ee/services/audit-log/audit-log-types";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApproverType
} from "@app/services/approval-policy/approval-policy-enums";
import {
  ImportPinLineOp,
  PINS_AWAITING_APPROVAL_STATUS,
  PINS_CHANGE_REQUEST_CLOSED_STATUS
} from "@app/services/secret-import-version/secret-import-version-types";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "@app/services/secret/secret-fns";
import { SecretOperations } from "@app/services/secret/secret-types";
import { ChangeRequestWebhookAction } from "@app/services/webhook/webhook-types";

import { SecretChangeRequestEvent } from "./secret-change-request-events";
import { secretChangeRequestServiceFactory } from "./secret-change-request-service";
import { ApprovalStatus, ImportPinChangeRequestOutcome, RequestState } from "./secret-change-request-types";

const buildSecretApprovalCommits = vi.fn();
const resolveRequester = vi.fn();
const runSecretChangeRequestSideEffects = vi.fn().mockResolvedValue(undefined);
const queueChangeRequestWebhook = vi.fn().mockResolvedValue(undefined);
const detectSecretApprovalCommitConflicts = vi.fn();
const applySecretApprovalCommitsV2Bridge = vi.fn();
const findMergedFolder = vi.fn();
const syncMergedSecrets = vi.fn().mockResolvedValue(undefined);
const notifySecretApprovalBypass = vi.fn().mockResolvedValue(undefined);
const BLIND_INDEXER = { generateBlindIndexes: vi.fn() };

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
const sizeLimitConfig = vi.hoisted(() => ({
  isCloud: false,
  SECRET_SIZE_LIMIT_MODE: "off" as "off" | "observe" | "enforce",
  SECRET_VALUE_MAX_BYTES: 100
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => sizeLimitConfig }));
vi.mock("./secret-change-request-commit-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secret-change-request-commit-fns")>()),
  secretApprovalRequestCommitFnsFactory: () => ({ buildSecretApprovalCommits, validateSecrets: vi.fn() })
}));
vi.mock("./secret-change-request-merge-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secret-change-request-merge-fns")>()),
  secretApprovalRequestMergeFnsFactory: () => ({
    detectSecretApprovalCommitConflicts,
    applySecretApprovalCommitsV2Bridge,
    findMergedFolder,
    syncMergedSecrets,
    notifySecretApprovalBypass
  })
}));
vi.mock("@app/services/secret-v2-bridge/secret-write-cipher-fns", () => ({
  prepareSecretWriteCiphers: async ({
    kmsDataKeyService,
    projectId
  }: {
    kmsDataKeyService: { createCipherPairWithDataKey: (ctx: unknown) => Promise<unknown> };
    projectId: string;
  }) => ({
    secretManager: await kmsDataKeyService.createCipherPairWithDataKey({ type: "secret-manager", projectId }),
    blindIndexer: BLIND_INDEXER
  })
}));
vi.mock("./secret-change-request-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secret-change-request-fns")>()),
  secretChangeRequestFnsFactory: () => ({
    resolveRequester,
    queueChangeRequestWebhook,
    runSecretChangeRequestSideEffects
  })
}));

const CALLER_TX = { isTx: "caller" } as unknown as Knex;
const OWN_TX = { isTx: "own", raw: vi.fn().mockResolvedValue(undefined) } as unknown as Knex;
const PRIMARY = { isPrimary: true } as unknown as Knex;
const POLICY = {
  id: "policy-1",
  name: "dev-policy",
  enforcementLevel: "hard",
  allowedSelfApprovals: true,
  bypassers: [] as { type: string; id: string }[],
  userApprovers: [{ userId: "approver-1" }],
  environments: [{ id: "env-1", slug: "dev", name: "Development" }]
};
const REVIEW_CREATED_AT = new Date("2026-02-01");
const APPROVAL_REQUEST = {
  id: "request-1",
  projectId: "project-1",
  organizationId: "org-1",
  policyId: "policy-1",
  requesterId: "user-1",
  type: ApprovalPolicyType.SecretChange,
  status: ApprovalRequestStatus.Open,
  currentStep: 1,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01")
};
const SECRET_CHANGE_REQUEST = {
  id: "change-1",
  approvalRequestId: "request-1",
  folderId: "folder-1",
  slug: "slug-1",
  hasMerged: false,
  bypassReason: null
};
const PINNED_IMPORT = {
  id: "import-1",
  folderId: "folder-1",
  importEnv: "env-prod",
  importPath: "/shared",
  isPinned: true
};
const REQUEST_STEP = {
  id: "step-1",
  requestId: "request-1",
  stepNumber: 1,
  requiredApprovals: 1,
  approvers: [
    { type: ApproverType.User, id: "approver-1" },
    { type: ApproverType.Group, id: "group-1" }
  ],
  approvals: [] as { id: string; stepId: string; approverUserId: string; decision: ApprovalRequestApprovalDecision }[]
};
const REJECTED_REVIEW = {
  id: "approval-2",
  stepId: "step-1",
  approverUserId: "approver-1",
  decision: ApprovalRequestApprovalDecision.Rejected
};
const PROJECT = { id: "project-1", name: "Project", orgId: "org-1" };
const REQUESTER = {
  requesterUserId: "user-1",
  machineIdentityId: null,
  requesterName: "Alice Smith",
  requesterEmail: "alice@example.com"
};
const BUNDLE = {
  folder: { id: "folder-1", envId: "env-1" },
  folderId: "folder-1",
  project: PROJECT,
  permission: {},
  commits: [
    { op: SecretOperations.Create, version: 1, key: "NEW_KEY", encryptedValue: Buffer.from("v"), type: "shared" },
    { op: SecretOperations.Delete, version: 3, key: "OLD_KEY", secretId: "secret-2", secretVersion: "version-2" }
  ],
  commitTagIds: { NEW_KEY: ["tag-1", "tag-2"] },
  tagIds: ["tag-1", "tag-2"],
  secretKeys: ["NEW_KEY", "OLD_KEY"]
};

const MERGED_FOLDER = {
  id: "folder-1",
  envId: "env-1",
  path: "/app",
  environmentSlug: "dev",
  environmentName: "Development"
};
const CIPHER = {
  cipher: "secret-manager",
  decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => Buffer.from(`plain:${cipherTextBlob.toString()}`)
};
const COMMIT_ROWS = [
  {
    id: "commit-1",
    op: SecretOperations.Create,
    key: "NEW_KEY",
    version: 1,
    secretId: null,
    secret: undefined,
    secretVersion: undefined,
    tags: [],
    oldSecretMetadata: []
  }
];
const APPLIED_SECRETS = {
  created: [{ id: "secret-1", key: "NEW_KEY", version: 1, tags: [], secretMetadata: [] }],
  updated: [],
  deleted: []
};

const TICKETLESS_RULE = {
  id: "rule-1",
  name: "Requester is Alice",
  conditions: [
    {
      id: "condition-1",
      inputId: null,
      connectionId: null,
      subject: "requester",
      constraint: "is-one-of",
      values: ["user:user-1"],
      prompt: null,
      contextConnectionIds: []
    }
  ]
};
const TICKET_RULE = {
  id: "rule-2",
  name: "Unused ticket",
  conditions: [
    {
      id: "condition-2",
      inputId: "input-1",
      connectionId: "connection-1",
      subject: "submitted-ticket",
      constraint: "not-used-before",
      values: [],
      prompt: null,
      contextConnectionIds: []
    }
  ]
};
const TICKET_INPUT = { id: "input-1", connectionId: "connection-1", subject: "submitted-ticket" };
const STORED_AUTO_APPROVAL = { inputs: [TICKET_INPUT], rules: [TICKETLESS_RULE, TICKET_RULE] };
const TICKET_INPUT_DETAILS = {
  connectionId: "connection-1",
  connectionName: "jira",
  subject: "submitted-ticket",
  label: "Jira ticket",
  placeholder: "PAY-123"
};
const TICKET_VALUE = { connectionId: "connection-1", subject: "submitted-ticket", value: "PAY-1" };
const PARSED_TICKET = {
  inputId: "input-1",
  connectionId: "connection-1",
  subject: "submitted-ticket",
  label: "Jira ticket",
  value: "PAY-1",
  id: "PAY-1",
  url: "https://jira.example.com/browse/PAY-1"
};
const evidenceFor = (approvedByRuleId: string | null) => ({
  version: 1,
  evaluatedAt: "2026-03-01T00:00:00.000Z",
  approvedByRuleId,
  inputs: [{ ...PARSED_TICKET, stableId: "10001" }],
  subjects: [{ connectionId: "connection-1", subject: "submitted-ticket", inputId: "input-1", facts: {}, error: null }],
  rules: [
    {
      id: "rule-2",
      name: "Unused ticket",
      passed: Boolean(approvedByRuleId),
      conditions: [
        {
          id: "condition-2",
          connectionId: "connection-1",
          subject: "submitted-ticket",
          constraint: "not-used-before",
          values: [],
          description: "Jira ticket was not used before",
          passed: Boolean(approvedByRuleId),
          reason: approvedByRuleId ? null : "PAY-1 was already used for another request"
        }
      ]
    }
  ]
});

const buildService = ({
  policy = POLICY as typeof POLICY | null,
  steps = [{ requiredApprovals: 1, approvers: [{ type: ApproverType.User, id: "approver-1" }] }],
  requestSteps = [REQUEST_STEP] as (typeof REQUEST_STEP)[],
  storedAutoApproval = undefined as { inputs: unknown[]; rules: unknown[] } | undefined,
  hasRuleWithoutInputs = Boolean(storedAutoApproval)
} = {}) => {
  let requestCounter = 0;
  const hasRole = vi.fn().mockReturnValue(false);
  const permission: Record<string, unknown> = { can: vi.fn().mockReturnValue(false), hasRole };
  permission.toAbility = () => permission;
  const licenseService = new FakeLicenseService().setPlan("org-1", { secretApproval: true });
  vi.spyOn(licenseService, "getPlan");
  const deps = {
    approvalRequestDAL: {
      findById: vi.fn().mockResolvedValue(APPROVAL_REQUEST),
      findByIdForUpdate: vi.fn().mockResolvedValue(APPROVAL_REQUEST),
      findStepsByRequestId: vi.fn().mockResolvedValue(requestSteps),
      findStepsByRequestIds: vi.fn().mockResolvedValue({ "request-1": requestSteps }),
      updateById: vi.fn((id: string, row: Record<string, unknown>) =>
        Promise.resolve({ ...APPROVAL_REQUEST, id, ...row, updatedAt: new Date("2026-03-01") })
      ),
      create: vi.fn((row: Record<string, unknown>) => {
        requestCounter += 1;
        return Promise.resolve({
          id: `request-${requestCounter}`,
          createdAt: new Date("2026-01-01"),
          updatedAt: new Date("2026-01-01"),
          ...row
        });
      }),
      transaction: vi.fn((cb: (tx: Knex) => Promise<unknown>) => cb(OWN_TX)),
      hasAutoApprovedRequestLinkingRecord: vi.fn().mockResolvedValue(false)
    },
    approvalRequestStepsDAL: {
      create: vi.fn((row: Record<string, unknown>) => Promise.resolve({ id: "step-1", ...row }))
    },
    approvalRequestStepEligibleApproversDAL: {
      create: vi.fn((row: Record<string, unknown>) => Promise.resolve({ id: "eligible-1", ...row }))
    },
    approvalRequestApprovalsDAL: {
      findOne: vi.fn().mockResolvedValue(null),
      create: vi.fn((row: Record<string, unknown>) =>
        Promise.resolve({ id: "approval-1", createdAt: REVIEW_CREATED_AT, ...row })
      ),
      updateById: vi.fn((id: string, row: Record<string, unknown>) =>
        Promise.resolve({ id, stepId: "step-1", approverUserId: "approver-1", createdAt: REVIEW_CREATED_AT, ...row })
      )
    },
    approvalPolicyDAL: {
      findByIdForShare: vi.fn().mockResolvedValue({ id: "policy-1" }),
      findStepsByPolicyId: vi.fn().mockResolvedValue(steps),
      findBypassersByPolicyIds: vi.fn().mockResolvedValue({})
    },
    secretChangeRequestDAL: {
      create: vi.fn((row: Record<string, unknown>) =>
        Promise.resolve({ id: "change-1", conflicts: null, bypassReason: null, statusChangedByUserId: null, ...row })
      ),
      findOne: vi.fn().mockResolvedValue(SECRET_CHANGE_REQUEST),
      findByProjectId: vi.fn().mockResolvedValue({ rows: [], totalCount: 0 }),
      countByProjectId: vi.fn().mockResolvedValue({ open: 2, closed: 1 }),
      updateById: vi.fn((id: string, row: Record<string, unknown>) =>
        Promise.resolve({
          ...SECRET_CHANGE_REQUEST,
          id,
          ...row,
          conflicts: typeof row.conflicts === "string" ? (JSON.parse(row.conflicts) as unknown) : row.conflicts
        })
      ),
      insertV2Bridge: vi.fn<(rows: Record<string, unknown>[], tx?: Knex) => Promise<Record<string, unknown>[]>>(
        (rows) => Promise.resolve(rows.map((row, index) => ({ id: `commit-${index}`, ...row })))
      ),
      insertApprovalSecretV2Tags: vi.fn().mockResolvedValue([]),
      findBySecretChangeIdBridgeSecretV2: vi.fn().mockResolvedValue(COMMIT_ROWS),
      findCommitsBySecretChangeIds: vi.fn().mockResolvedValue([]),
      findCommitSummariesBySecretChangeId: vi
        .fn()
        .mockResolvedValue([{ secretKey: "NEW_KEY", operation: SecretOperations.Create }]),
      primaryNode: vi.fn().mockReturnValue(PRIMARY),
      insertImportVersions: vi.fn().mockResolvedValue([]),
      findImportVersionsBySecretChangeIds: vi.fn().mockResolvedValue([]),
      findImportVersionSummariesBySecretChangeIds: vi.fn().mockResolvedValue([]),
      findOpenBySecretImportId: vi.fn().mockResolvedValue([])
    },
    secretImportDAL: {
      findOne: vi.fn().mockResolvedValue(PINNED_IMPORT),
      update: vi.fn().mockResolvedValue([PINNED_IMPORT]),
      updateById: vi.fn().mockResolvedValue(PINNED_IMPORT)
    },
    secretImportVersionDAL: {
      findPinsByImportId: vi.fn().mockResolvedValue([]),
      upsertNewerPins: vi.fn().mockResolvedValue(0),
      delete: vi.fn().mockResolvedValue([]),
      findTagsBySecretIds: vi
        .fn()
        .mockResolvedValue({ tagsBySecretId: new Map(), lastRecordedTagsBySecretId: new Map() })
    },
    auditLogService: { createAuditLog: vi.fn().mockResolvedValue(undefined) },
    secretQueueService: { syncSecrets: vi.fn().mockResolvedValue(undefined) },
    projectEnvDAL: {
      findOne: vi.fn().mockResolvedValue({ id: "env-prod", slug: "prod", name: "Production" }),
      findByIdIncludingExpired: vi.fn().mockResolvedValue({ id: "env-prod", slug: "prod", name: "Production" })
    },
    autoApprovalService: {
      findByPolicyIds: vi.fn().mockResolvedValue(new Map(storedAutoApproval ? [["policy-1", storedAutoApproval]] : [])),
      hasRuleWithoutInputs: vi.fn().mockReturnValue(hasRuleWithoutInputs),
      areInputsRequiredTogether: vi.fn().mockReturnValue(false),
      getInputDetails: vi.fn().mockResolvedValue([TICKET_INPUT_DETAILS]),
      parseInputValues: vi.fn().mockResolvedValue([PARSED_TICKET]),
      evaluate: vi.fn().mockResolvedValue(evidenceFor("rule-2"))
    },
    eventEmitter: { emit: vi.fn().mockResolvedValue(undefined) },
    secretsPermissionService: {
      getSecretsPermission: vi.fn().mockResolvedValue({ permission, folderGrants: FolderGrants.none() })
    },
    membershipUserDAL: {
      find: vi.fn().mockResolvedValue([{ actorUserId: "approver-1", isActive: true }])
    },
    userDAL: {
      find: vi.fn().mockResolvedValue([
        { id: "approver-1", email: "approver@example.com", username: "approver", firstName: "App", lastName: "Rover" },
        { id: "user-1", email: "alice@example.com", username: "alice", firstName: "Alice", lastName: "Smith" }
      ])
    },
    licenseService,
    userGroupMembershipDAL: {
      findGroupMembershipsByUserIdInOrg: vi.fn().mockResolvedValue([]),
      find: vi.fn().mockResolvedValue([])
    },
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn().mockResolvedValue(CIPHER) },
    secretV2BridgeDAL: { invalidateSecretCacheByProjectId: vi.fn().mockResolvedValue(undefined) },
    projectDAL: { findById: vi.fn().mockResolvedValue(PROJECT) },
    folderDAL: {
      findSecretPathByFolderIds: vi
        .fn()
        .mockResolvedValue([{ environmentSlug: "dev", environmentName: "Development", path: "/app" }]),
      lockFoldersForUpdate: vi.fn().mockResolvedValue([]),
      lockFoldersForNoKeyUpdate: vi.fn().mockResolvedValue([])
    },
    secretChangePolicyService: {
      findSecretChangePolicyById: vi.fn().mockResolvedValue(policy),
      getSecretApprovalPolicy: vi.fn().mockResolvedValue(policy)
    }
  };
  const service = secretChangeRequestServiceFactory(
    deps as unknown as Parameters<typeof secretChangeRequestServiceFactory>[0]
  );
  return { service, deps, hasRole };
};

const asActorContext = ({
  actor = ActorType.USER,
  actorId,
  actorOrgId = "org-1",
  ...rest
}: Record<string, unknown>) => ({
  ...rest,
  actor: {
    principal: { type: actor, id: actorId, authMethod: null },
    org: { id: actorOrgId, rootOrgId: actorOrgId, parentOrgId: null }
  } as unknown as TActorContext
});

const dto = (overrides: Record<string, unknown> = {}) =>
  asActorContext({
    actor: ActorType.USER,
    actorId: "user-1",
    actorOrgId: "org-1",
    projectId: "project-1",
    environment: "dev",
    secretPath: "/",
    commitMessage: "msg",
    policy: { id: "policy-1" },
    data: { [SecretOperations.Create]: [{ secretKey: "NEW_KEY", secretValue: "v" }] },
    ...overrides
  });

type TGenerateInput = Parameters<
  ReturnType<typeof buildService>["service"]["generateSecretApprovalRequestV2Bridge"]
>[0];
const generate = (service: ReturnType<typeof buildService>["service"], overrides: Record<string, unknown> = {}) =>
  service.generateSecretApprovalRequestV2Bridge(dto(overrides) as unknown as TGenerateInput);

describe("secretChangeRequest generateSecretApprovalRequestV2Bridge", () => {
  beforeEach(() => {
    buildSecretApprovalCommits.mockReset().mockResolvedValue(BUNDLE);
    resolveRequester.mockReset().mockResolvedValue(REQUESTER);
    runSecretChangeRequestSideEffects.mockClear();
  });

  test("writes the request envelope, steps, change row and commits in its own transaction", async () => {
    const { service, deps } = buildService();

    const result = await generate(service);

    expect(buildSecretApprovalCommits).toHaveBeenCalledWith(expect.objectContaining({ policy: { id: "policy-1" } }));
    expect(deps.approvalRequestDAL.transaction).toHaveBeenCalledTimes(1);
    expect(deps.approvalPolicyDAL.findByIdForShare).toHaveBeenCalledWith("policy-1", OWN_TX);
    expect(deps.secretChangePolicyService.findSecretChangePolicyById).toHaveBeenCalledWith("policy-1", OWN_TX);
    expect(deps.approvalPolicyDAL.findStepsByPolicyId).toHaveBeenCalledWith("policy-1", OWN_TX);
    expect(deps.approvalPolicyDAL.findByIdForShare.mock.invocationCallOrder[0]).toBeLessThan(
      deps.secretChangePolicyService.findSecretChangePolicyById.mock.invocationCallOrder[0]
    );
    expect(resolveRequester).toHaveBeenCalledWith(ActorType.USER, "user-1", OWN_TX);

    expect(deps.approvalRequestDAL.create).toHaveBeenCalledWith(
      {
        projectId: "project-1",
        organizationId: "org-1",
        policyId: "policy-1",
        requesterId: "user-1",
        machineIdentityId: null,
        requesterName: "Alice Smith",
        requesterEmail: "alice@example.com",
        type: ApprovalPolicyType.SecretChange,
        status: ApprovalRequestStatus.Open,
        justification: undefined,
        currentStep: 1,
        requestData: { version: 1, requestData: {} },
        expiresAt: undefined,
        scopeType: null,
        scopeId: null
      },
      OWN_TX
    );
    expect(deps.approvalRequestStepsDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "request-1", stepNumber: 1, requiredApprovals: 1 }),
      OWN_TX
    );
    expect(deps.approvalRequestStepEligibleApproversDAL.create).toHaveBeenCalledWith(
      { stepId: "step-1", userId: "approver-1", groupId: null },
      OWN_TX
    );

    expect(deps.secretChangeRequestDAL.create).toHaveBeenCalledWith(
      {
        approvalRequestId: "request-1",
        folderId: "folder-1",
        slug: expect.any(String) as string,
        hasMerged: false,
        commitMessage: "msg"
      },
      OWN_TX
    );

    const [commitRows, commitTx] = deps.secretChangeRequestDAL.insertV2Bridge.mock.calls[0];
    expect(commitTx).toBe(OWN_TX);
    expect(commitRows).toEqual([
      expect.objectContaining({ op: SecretOperations.Create, key: "NEW_KEY", secretChangeId: "change-1" }),
      expect.objectContaining({
        op: SecretOperations.Delete,
        key: "OLD_KEY",
        secretId: "secret-2",
        secretChangeId: "change-1"
      })
    ]);
    commitRows.forEach((row: Record<string, unknown>) => {
      expect(row).not.toHaveProperty("requestId");
      expect(row).not.toHaveProperty("type");
    });

    expect(deps.secretChangeRequestDAL.insertApprovalSecretV2Tags).toHaveBeenCalledWith(
      [
        { secretId: "commit-0", tagId: "tag-1" },
        { secretId: "commit-0", tagId: "tag-2" }
      ],
      OWN_TX
    );

    expect(result).toMatchObject({
      id: "request-1",
      policyId: "policy-1",
      status: RequestState.Open,
      slug: expect.any(String) as string,
      folderId: "folder-1",
      hasMerged: false,
      committerUserId: "user-1",
      committerIdentityId: null,
      commitMessage: "msg",
      commits: [expect.objectContaining({ id: "commit-0" }), expect.objectContaining({ id: "commit-1" })]
    });

    expect(runSecretChangeRequestSideEffects).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalRequest: expect.objectContaining({ id: "request-1" }) as object,
        secretChangeRequest: expect.objectContaining({ id: "change-1" }) as object,
        policy: POLICY,
        project: PROJECT,
        environment: "dev",
        secretPath: "/",
        secretKeys: ["NEW_KEY", "OLD_KEY"],
        tx: undefined
      })
    );
  });

  test("joins the caller's transaction and passes it to post-processing", async () => {
    const { service, deps } = buildService();

    await generate(service, { trx: CALLER_TX });

    expect(deps.approvalRequestDAL.transaction).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.create).toHaveBeenCalledWith(expect.anything(), CALLER_TX);
    expect(deps.secretChangeRequestDAL.create).toHaveBeenCalledWith(expect.anything(), CALLER_TX);
    expect(deps.secretChangeRequestDAL.insertV2Bridge).toHaveBeenCalledWith(expect.anything(), CALLER_TX);
    expect(deps.secretChangeRequestDAL.insertApprovalSecretV2Tags).toHaveBeenCalledWith(expect.anything(), CALLER_TX);
    expect(runSecretChangeRequestSideEffects).toHaveBeenCalledWith(expect.objectContaining({ tx: CALLER_TX }));
  });

  test("skips post-processing when asked and skips the tag insert when there are no tags", async () => {
    buildSecretApprovalCommits.mockResolvedValue({ ...BUNDLE, commitTagIds: {}, tagIds: [] });
    const { service, deps } = buildService();

    await generate(service, { skipPostProcessing: true });

    expect(deps.secretChangeRequestDAL.insertApprovalSecretV2Tags).not.toHaveBeenCalled();
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
  });

  test("writes nothing when the policy no longer exists on the global approval system", async () => {
    const { service, deps } = buildService({ policy: null });

    await expect(generate(service)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.approvalRequestDAL.create).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.create).not.toHaveBeenCalled();
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
  });

  test("writes nothing when the policy is deleted while the request waits on its lock", async () => {
    const { service, deps } = buildService();
    deps.approvalPolicyDAL.findByIdForShare.mockResolvedValueOnce(undefined);

    await expect(generate(service)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.secretChangePolicyService.findSecretChangePolicyById).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.findStepsByPolicyId).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.create).not.toHaveBeenCalled();
  });

  test("refuses a policy without an approval step", async () => {
    const { service, deps } = buildService({ steps: [] });

    const result = generate(service);
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow("has no approval step configured");
    expect(deps.approvalRequestDAL.create).not.toHaveBeenCalled();
  });

  test("stores a machine identity requester on machineIdentityId", async () => {
    resolveRequester.mockResolvedValue({
      requesterUserId: null,
      machineIdentityId: "identity-1",
      requesterName: "ci-bot",
      requesterEmail: ""
    });
    const { service, deps } = buildService();

    const result = await generate(service, { actor: ActorType.IDENTITY, actorId: "identity-1" });

    expect(deps.approvalRequestDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ requesterId: null, machineIdentityId: "identity-1", requesterName: "ci-bot" }),
      OWN_TX
    );
    expect(result).toMatchObject({ committerUserId: null, committerIdentityId: "identity-1" });
  });
});

describe("secretChangeRequest reviewApproval", () => {
  beforeEach(() => {
    queueChangeRequestWebhook.mockClear();
  });

  const review = (service: ReturnType<typeof buildService>["service"], overrides: Record<string, unknown> = {}) =>
    service.reviewApproval(
      asActorContext({
        approvalId: "request-1",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1",
        status: ApprovalStatus.APPROVED,
        comment: "ship it",
        ...overrides
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["reviewApproval"]>[0]
    );

  test("records an approver's decision on the current step under the request lock and queues the webhook", async () => {
    const { service, deps } = buildService();

    const result = await review(service);

    expect(deps.secretsPermissionService.getSecretsPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({
          principal: expect.objectContaining({ id: "approver-1" }) as unknown
        }) as unknown,
        projectId: "project-1"
      })
    );
    expect(deps.approvalRequestDAL.transaction).toHaveBeenCalledTimes(1);
    expect(deps.approvalRequestDAL.findByIdForUpdate).toHaveBeenCalledWith("request-1", OWN_TX);
    expect(deps.approvalRequestApprovalsDAL.findOne).toHaveBeenCalledWith(
      { stepId: "step-1", approverUserId: "approver-1" },
      OWN_TX
    );
    expect(deps.approvalRequestApprovalsDAL.create).toHaveBeenCalledWith(
      {
        stepId: "step-1",
        approverUserId: "approver-1",
        decision: ApprovalRequestApprovalDecision.Approved,
        comment: "ship it"
      },
      OWN_TX
    );

    expect(queueChangeRequestWebhook).toHaveBeenCalledWith({
      action: ChangeRequestWebhookAction.Reviewed,
      approvalRequest: APPROVAL_REQUEST,
      secretChangeRequest: SECRET_CHANGE_REQUEST,
      policy: POLICY,
      project: PROJECT,
      environment: "dev",
      environmentName: "Development",
      secretPath: "/app"
    });

    expect(result).toEqual({
      id: "approval-1",
      status: ApprovalStatus.APPROVED,
      requestId: "request-1",
      reviewerUserId: "approver-1",
      comment: "ship it",
      createdAt: REVIEW_CREATED_AT,
      updatedAt: REVIEW_CREATED_AT,
      projectId: "project-1"
    });
  });

  test("updates the reviewer's existing decision instead of adding a second row", async () => {
    const { service, deps } = buildService();
    deps.approvalRequestApprovalsDAL.findOne.mockResolvedValue({ id: "approval-9" });

    const result = await review(service, { status: ApprovalStatus.REJECTED, comment: undefined });

    expect(deps.approvalRequestApprovalsDAL.create).not.toHaveBeenCalled();
    expect(deps.approvalRequestApprovalsDAL.updateById).toHaveBeenCalledWith(
      "approval-9",
      { decision: ApprovalRequestApprovalDecision.Rejected, comment: null },
      OWN_TX
    );
    expect(result).toMatchObject({ id: "approval-9", status: ApprovalStatus.REJECTED, comment: null });
  });

  test("a rejection takes back the request's auto-approval under the request lock", async () => {
    const { service, deps } = buildService();
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue({ ...APPROVAL_REQUEST, autoApprovedAt: new Date() });

    await review(service, { status: ApprovalStatus.REJECTED });

    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith("request-1", { autoApprovedAt: null }, OWN_TX);
  });

  test("an approval, or a rejection of a request nothing auto-approved, leaves the request as it is", async () => {
    const approvedOnAutoApproved = buildService();
    approvedOnAutoApproved.deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovedAt: new Date()
    });
    await review(approvedOnAutoApproved.service);

    const rejectedOnReviewed = buildService();
    await review(rejectedOnReviewed.service, { status: ApprovalStatus.REJECTED });

    [approvedOnAutoApproved, rejectedOnReviewed].forEach(({ deps }) => {
      expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    });
  });

  test("emits approved only for the review that meets the last required approval, and rejected for a rejection", async () => {
    const pending = buildService();
    await review(pending.service);

    const completing = buildService();
    const approvedStep = {
      ...REQUEST_STEP,
      approvals: [
        {
          id: "approval-1",
          stepId: "step-1",
          approverUserId: "approver-1",
          decision: ApprovalRequestApprovalDecision.Approved
        }
      ]
    };
    completing.deps.approvalRequestDAL.findStepsByRequestId
      .mockResolvedValueOnce([REQUEST_STEP])
      .mockResolvedValueOnce([REQUEST_STEP])
      .mockResolvedValueOnce([approvedStep]);
    await review(completing.service);

    const rejecting = buildService();
    await review(rejecting.service, { status: ApprovalStatus.REJECTED });

    expect(pending.deps.eventEmitter.emit).not.toHaveBeenCalled();
    expect(completing.deps.eventEmitter.emit.mock.calls).toMatchObject([
      [
        [{ type: SecretChangeRequestEvent.Approved, data: { resourceId: "policy-1", targetIds: ["request-1"] } }],
        OWN_TX
      ]
    ]);
    expect(rejecting.deps.eventEmitter.emit.mock.calls).toMatchObject([
      [[{ type: SecretChangeRequestEvent.Rejected }], OWN_TX]
    ]);
  });

  test("emits rejected again only when the reviewer's previous decision was not a rejection", async () => {
    const reRejecting = buildService();
    reRejecting.deps.approvalRequestApprovalsDAL.findOne.mockResolvedValue({
      id: "approval-9",
      decision: ApprovalRequestApprovalDecision.Rejected
    });
    await review(reRejecting.service, { status: ApprovalStatus.REJECTED, comment: "fix the typo first" });

    const changingMind = buildService();
    changingMind.deps.approvalRequestApprovalsDAL.findOne.mockResolvedValue({
      id: "approval-9",
      decision: ApprovalRequestApprovalDecision.Approved
    });
    await review(changingMind.service, { status: ApprovalStatus.REJECTED });

    expect(reRejecting.deps.eventEmitter.emit).not.toHaveBeenCalled();
    expect(changingMind.deps.eventEmitter.emit.mock.calls).toMatchObject([
      [[{ type: SecretChangeRequestEvent.Rejected }], OWN_TX]
    ]);
  });

  test("lets a project admin, the committer and a group member review", async () => {
    const { service, deps, hasRole } = buildService();

    hasRole.mockReturnValueOnce(true);
    await expect(review(service, { actorId: "outsider" })).resolves.toMatchObject({ reviewerUserId: "outsider" });
    expect(hasRole).toHaveBeenCalledWith({ slug: ProjectMembershipRole.Admin });

    await expect(review(service, { actorId: "user-1" })).resolves.toMatchObject({ reviewerUserId: "user-1" });

    deps.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg.mockResolvedValueOnce([{ groupId: "group-1" }]);
    await expect(review(service, { actorId: "member-1" })).resolves.toMatchObject({ reviewerUserId: "member-1" });
    expect(deps.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg).toHaveBeenCalledWith("member-1", "org-1");
  });

  test("forbids a user who is neither admin, committer nor an eligible approver", async () => {
    const { service, deps } = buildService();

    await expect(review(service, { actorId: "outsider" })).rejects.toBeInstanceOf(ForbiddenRequestError);
    expect(deps.approvalRequestDAL.transaction).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("reviews an existing request when the plan lacks secret approvals", async () => {
    const { service, deps } = buildService();
    deps.licenseService.setPlan("org-1", { secretApproval: false });

    await expect(review(service)).resolves.toMatchObject({ status: ApprovalStatus.APPROVED });
    expect(deps.licenseService.getPlan).not.toHaveBeenCalled();
    expect(deps.approvalRequestApprovalsDAL.create).toHaveBeenCalledTimes(1);
  });

  test("reads an unknown id or a request of another type as not found", async () => {
    const { service, deps } = buildService();

    deps.approvalRequestDAL.findById.mockResolvedValueOnce(null);
    await expect(review(service)).rejects.toBeInstanceOf(NotFoundError);

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({ ...APPROVAL_REQUEST, type: ApprovalPolicyType.PamAccess });
    await expect(review(service)).rejects.toBeInstanceOf(NotFoundError);

    deps.secretChangeRequestDAL.findOne.mockResolvedValueOnce(null);
    await expect(review(service)).rejects.toBeInstanceOf(NotFoundError);
  });

  test("refuses a non-user actor and a request that is not open", async () => {
    const { service, deps } = buildService();

    await expect(review(service, { actor: ActorType.IDENTITY })).rejects.toThrow("Must be a user");

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(review(service)).rejects.toThrow("You can only review open approval requests");

    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(review(service)).rejects.toThrow("You can only review open approval requests");
    expect(deps.approvalRequestApprovalsDAL.create).not.toHaveBeenCalled();
  });

  test("refuses a request whose policy is gone", async () => {
    const { service, deps } = buildService();

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({ ...APPROVAL_REQUEST, policyId: null });
    await expect(review(service)).rejects.toThrow("has been deleted");
    expect(deps.secretChangePolicyService.findSecretChangePolicyById).not.toHaveBeenCalled();

    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValueOnce(undefined);
    await expect(review(service)).rejects.toThrow("has been deleted");
  });

  test("refuses a self review when the policy disallows it", async () => {
    const { service } = buildService({ policy: { ...POLICY, allowedSelfApprovals: false } });

    await expect(review(service, { actorId: "user-1" })).rejects.toThrow("review their own request");
  });

  test("refuses a request without a current step", async () => {
    const { service, deps } = buildService();
    deps.approvalRequestDAL.findStepsByRequestId.mockResolvedValueOnce([]);

    await expect(review(service)).rejects.toThrow("has no approval step to review");
  });

  test("keeps the review when the webhook cannot be queued or the folder is gone", async () => {
    const { service, deps } = buildService();

    queueChangeRequestWebhook.mockRejectedValueOnce(new Error("redis down"));
    await expect(review(service)).resolves.toMatchObject({ reviewerUserId: "approver-1" });

    deps.folderDAL.findSecretPathByFolderIds.mockResolvedValueOnce([]);
    await expect(review(service)).resolves.toMatchObject({ reviewerUserId: "approver-1" });
    expect(queueChangeRequestWebhook).toHaveBeenCalledTimes(1);
  });
});

describe("secretChangeRequest mergeSecretApprovalRequest", () => {
  const approvedBy = (...userIds: string[]) =>
    userIds.map((approverUserId, index) => ({
      id: `approval-${index}`,
      stepId: "step-1",
      approverUserId,
      decision: ApprovalRequestApprovalDecision.Approved
    }));
  const stepWith = (overrides: Partial<typeof REQUEST_STEP>) => ({ ...REQUEST_STEP, ...overrides });

  beforeEach(() => {
    queueChangeRequestWebhook.mockClear();
    syncMergedSecrets.mockClear();
    notifySecretApprovalBypass.mockClear();
    detectSecretApprovalCommitConflicts
      .mockReset()
      .mockResolvedValue({ conflicts: [], creates: COMMIT_ROWS, updates: [], deletes: [] });
    applySecretApprovalCommitsV2Bridge.mockReset().mockResolvedValue(APPLIED_SECRETS);
    findMergedFolder.mockReset().mockResolvedValue(MERGED_FOLDER);
  });

  const merge = (service: ReturnType<typeof buildService>["service"], overrides: Record<string, unknown> = {}) =>
    service.mergeSecretApprovalRequest(
      asActorContext({
        approvalId: "request-1",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1",
        ...overrides
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["mergeSecretApprovalRequest"]>[0]
    );

  test("applies the commits under the request lock, closes the request and reports the merge", async () => {
    const { service, deps } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });

    const result = await merge(service);

    expect(deps.approvalRequestDAL.findByIdForUpdate).toHaveBeenCalledWith("request-1", OWN_TX);
    expect(detectSecretApprovalCommitConflicts).toHaveBeenCalledWith({ folderId: "folder-1", commits: COMMIT_ROWS });
    expect(deps.kmsDataKeyService.createCipherPairWithDataKey).toHaveBeenCalledTimes(1);
    expect(applySecretApprovalCommitsV2Bridge).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        folderId: "folder-1",
        environment: "dev",
        envId: "env-1",
        secretPath: "/app",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1",
        cipher: CIPHER,
        blindIndexer: BLIND_INDEXER,
        creates: COMMIT_ROWS,
        updates: [],
        deletes: [],
        tx: OWN_TX
      })
    );
    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-1",
      { conflicts: "[]", hasMerged: true, statusChangedByUserId: "approver-1", bypassReason: null },
      OWN_TX
    );
    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-1",
      { status: ApprovalRequestStatus.Closed },
      OWN_TX
    );
    expect(deps.secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledWith("project-1", OWN_TX);

    expect(syncMergedSecrets).toHaveBeenCalledWith({
      projectId: "project-1",
      actorOrgId: "org-1",
      actor: ActorType.USER,
      actorId: "approver-1",
      folder: MERGED_FOLDER,
      secrets: APPLIED_SECRETS,
      referenceSyncs: []
    });
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        action: ChangeRequestWebhookAction.Merged,
        approvalRequest: expect.objectContaining({ status: ApprovalRequestStatus.Closed }) as unknown,
        secretChangeRequest: expect.objectContaining({ hasMerged: true }) as unknown,
        environment: "dev",
        secretPath: "/app",
        isBypassed: false
      })
    );
    expect(notifySecretApprovalBypass).not.toHaveBeenCalled();

    expect(result).toMatchObject({
      projectId: "project-1",
      isMergedViaBypass: false,
      secrets: APPLIED_SECRETS,
      approval: {
        id: "request-1",
        slug: "slug-1",
        status: ApprovalRequestStatus.Closed,
        hasMerged: true,
        conflicts: [],
        statusChangedByUserId: "approver-1",
        committerUserId: "user-1",
        commits: [{ id: "commit-1", key: "NEW_KEY", secretVersion: null }]
      },
      secretMutationEvents: [
        {
          type: EventType.CREATE_SECRET,
          metadata: { environment: "dev", secretPath: "/app", secretId: "secret-1", secretKey: "NEW_KEY" }
        }
      ],
      requestedByActor: { type: ActorType.USER, metadata: { userId: "user-1" } }
    });
  });

  test("counts an approval from a member of an approver group", async () => {
    const { service, deps } = buildService({
      requestSteps: [
        stepWith({ approvers: [{ type: ApproverType.Group, id: "group-1" }], approvals: approvedBy("member-1") })
      ]
    });
    deps.userGroupMembershipDAL.find.mockResolvedValue([{ userId: "member-1" }]);
    deps.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg.mockResolvedValue([{ groupId: "group-1" }]);

    await expect(merge(service, { actorId: "member-1" })).resolves.toMatchObject({ isMergedViaBypass: false });
    expect(deps.userGroupMembershipDAL.find).toHaveBeenCalledWith({ groupId: "group-1" });
  });

  test("ignores an approval from someone who is not an approver on the step", async () => {
    const { service, hasRole } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("admin-1") })] });
    hasRole.mockReturnValue(true);

    await expect(merge(service, { actorId: "admin-1" })).rejects.toThrow(
      new BadRequestError({ message: "Secret approval request 'slug-1' needs 1 approval(s) on step 1 and has 0." })
    );
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
  });

  test("requires every step to be approved, not only the current one", async () => {
    const { service } = buildService({
      requestSteps: [
        stepWith({ approvals: approvedBy("approver-1") }),
        stepWith({
          id: "step-2",
          stepNumber: 2,
          requiredApprovals: 2,
          approvers: [{ type: ApproverType.User, id: "approver-2" }],
          approvals: []
        })
      ]
    });

    await expect(merge(service)).rejects.toThrow(
      new BadRequestError({ message: "Secret approval request 'slug-1' needs 2 approval(s) on step 2 and has 0." })
    );
  });

  test("lets a soft policy without bypassers merge unapproved and records the bypass", async () => {
    const { service, deps } = buildService({ policy: { ...POLICY, enforcementLevel: "soft" } });

    const result = await merge(service, { actorId: "user-1", bypassReason: "  incident response  " });

    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-1",
      expect.objectContaining({ hasMerged: true, bypassReason: "incident response" }),
      OWN_TX
    );
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(expect.objectContaining({ isBypassed: true }));
    expect(notifySecretApprovalBypass).toHaveBeenCalledWith({
      project: PROJECT,
      environmentName: "Development",
      secretPath: "/app",
      actorId: "user-1",
      approverUserIds: ["approver-1"]
    });
    expect(result).toMatchObject({ isMergedViaBypass: true, approval: { bypassReason: "incident response" } });
  });

  test("only a listed bypasser, directly or through a group, can bypass a soft policy", async () => {
    const policy = { ...POLICY, enforcementLevel: "soft", bypassers: [{ type: "group", id: "group-9" }] };
    const bypass = { actorId: "user-1", bypassReason: "incident response" };
    const refused = buildService({ policy });
    await expect(merge(refused.service, bypass)).rejects.toBeInstanceOf(BadRequestError);

    const allowed = buildService({ policy });
    allowed.deps.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg.mockResolvedValue([{ groupId: "group-9" }]);
    await expect(merge(allowed.service, bypass)).resolves.toMatchObject({ isMergedViaBypass: true });

    const direct = buildService({ policy: { ...policy, bypassers: [{ type: "user", id: "user-1" }] } });
    await expect(merge(direct.service, bypass)).resolves.toMatchObject({ isMergedViaBypass: true });
  });

  test("refuses a bypass merge without a reason of at least 10 characters", async () => {
    const { service, deps } = buildService({ policy: { ...POLICY, enforcementLevel: "soft" } });
    const refusal = new BadRequestError({
      message: "A bypass reason of at least 10 characters is required to bypass approvals"
    });

    await expect(merge(service, { actorId: "user-1" })).rejects.toThrow(refusal);
    await expect(merge(service, { actorId: "user-1", bypassReason: "   " })).rejects.toThrow(refusal);
    await expect(merge(service, { actorId: "user-1", bypassReason: "too short" })).rejects.toThrow(refusal);
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses when an approval is withdrawn between the checks and the lock", async () => {
    const { service, deps } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });
    deps.approvalRequestDAL.findStepsByRequestId
      .mockResolvedValueOnce([stepWith({ approvals: approvedBy("approver-1") })])
      .mockResolvedValueOnce([
        stepWith({
          approvals: [
            {
              id: "approval-0",
              stepId: "step-1",
              approverUserId: "approver-1",
              decision: ApprovalRequestApprovalDecision.Rejected
            }
          ]
        })
      ]);

    await expect(merge(service)).rejects.toThrow(
      new BadRequestError({ message: "Secret approval request 'slug-1' needs 1 approval(s) on step 1 and has 0." })
    );
    expect(deps.approvalRequestDAL.findStepsByRequestId).toHaveBeenNthCalledWith(2, "request-1", OWN_TX);
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("does not persist a bypass reason on a fully approved merge", async () => {
    const { service, deps } = buildService({
      policy: { ...POLICY, enforcementLevel: "soft" },
      requestSteps: [stepWith({ approvals: approvedBy("approver-1") })]
    });

    await merge(service, { bypassReason: "not needed" });

    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-1",
      expect.objectContaining({ bypassReason: null }),
      OWN_TX
    );
    expect(notifySecretApprovalBypass).not.toHaveBeenCalled();
  });

  test("merges an existing request when the plan lacks secret approvals", async () => {
    const { service, deps } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });
    deps.licenseService.setPlan("org-1", { secretApproval: false });

    await expect(merge(service)).resolves.toMatchObject({ isMergedViaBypass: false });
    expect(deps.licenseService.getPlan).not.toHaveBeenCalled();
    expect(applySecretApprovalCommitsV2Bridge).toHaveBeenCalledTimes(1);
  });

  test("refuses a non-user actor, a merged request and a request that is not open", async () => {
    const { service, deps } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });

    await expect(merge(service, { actor: ActorType.IDENTITY })).rejects.toThrow(
      new BadRequestError({ message: "Must be a user" })
    );

    deps.secretChangeRequestDAL.findOne.mockResolvedValueOnce({
      ...SECRET_CHANGE_REQUEST,
      hasMerged: true
    });
    await expect(merge(service)).rejects.toThrow(
      new BadRequestError({ message: "This secret approval request has already been merged." })
    );

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(merge(service)).rejects.toThrow(
      new BadRequestError({ message: "You can only merge open approval requests" })
    );
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
  });

  test("refuses when the request was closed between the checks and the lock", async () => {
    const { service, deps } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });

    await expect(merge(service)).rejects.toBeInstanceOf(BadRequestError);
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("reads an unknown id or a request of another type as not found", async () => {
    const { service, deps } = buildService();
    deps.approvalRequestDAL.findById.mockResolvedValueOnce(null);
    await expect(merge(service)).rejects.toBeInstanceOf(NotFoundError);

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({ ...APPROVAL_REQUEST, type: ApprovalPolicyType.PamAccess });
    await expect(merge(service)).rejects.toBeInstanceOf(NotFoundError);
  });

  test("refuses a request whose policy is gone", async () => {
    const { service } = buildService({ policy: null });
    await expect(merge(service)).rejects.toThrow(
      new BadRequestError({ message: "The policy associated with this secret approval request has been deleted." })
    );
  });

  test("refuses a request whose folder's environment the policy no longer covers", async () => {
    const { service, deps } = buildService({
      policy: { ...POLICY, environments: [{ id: "env-2", slug: "staging", name: "Staging" }] },
      requestSteps: [stepWith({ approvals: approvedBy("approver-1") })]
    });

    await expect(merge(service)).rejects.toThrow(
      new BadRequestError({
        message: "The policy associated with this secret approval request is not linked to the environment."
      })
    );
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("forbids a user who is neither admin, requester nor an eligible approver", async () => {
    const { service } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });
    await expect(merge(service, { actorId: "stranger-1" })).rejects.toBeInstanceOf(ForbiddenRequestError);
  });

  test("merges an auto-approved request without a review and without a bypass", async () => {
    const autoApproved = { ...APPROVAL_REQUEST, autoApprovedAt: new Date("2026-03-01") };
    const { service, deps } = buildService();
    deps.approvalRequestDAL.findById.mockResolvedValue(autoApproved);
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue(autoApproved);

    await expect(merge(service, { actorId: "user-1" })).resolves.toMatchObject({
      isMergedViaBypass: false,
      approval: { hasMerged: true, bypassReason: null }
    });
    expect(notifySecretApprovalBypass).not.toHaveBeenCalled();
  });

  test("refuses when the auto-approval read before the lock is not on the locked request", async () => {
    const { service, deps } = buildService();
    deps.approvalRequestDAL.findById.mockResolvedValue({ ...APPROVAL_REQUEST, autoApprovedAt: new Date() });

    await expect(merge(service)).rejects.toThrow("needs 1 approval(s) on step 1 and has 0");
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
  });

  test("lets the requester merge once the approvers have approved", async () => {
    const { service } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });
    await expect(merge(service, { actorId: "user-1" })).resolves.toMatchObject({ isMergedViaBypass: false });
  });

  test("keeps the merge when the webhook cannot be queued", async () => {
    const { service } = buildService({ requestSteps: [stepWith({ approvals: approvedBy("approver-1") })] });
    queueChangeRequestWebhook.mockRejectedValueOnce(new Error("redis down"));

    await expect(merge(service)).resolves.toMatchObject({ approval: { hasMerged: true } });
    expect(syncMergedSecrets).toHaveBeenCalledTimes(1);
  });
});

describe("secretChangeRequest updateApprovalStatus", () => {
  beforeEach(() => {
    queueChangeRequestWebhook.mockClear();
  });

  const setStatus = (service: ReturnType<typeof buildService>["service"], overrides: Record<string, unknown> = {}) =>
    service.updateApprovalStatus(
      asActorContext({
        approvalId: "request-1",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1",
        status: RequestState.Closed,
        ...overrides
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["updateApprovalStatus"]>[0]
    );

  test("closes an open request on both tables under the request lock and queues the webhook", async () => {
    const { service, deps } = buildService();

    const result = await setStatus(service);

    expect(deps.licenseService.getPlan).toHaveBeenCalledWith("org-1");
    expect(deps.approvalRequestDAL.findByIdForUpdate).toHaveBeenCalledWith("request-1", OWN_TX);
    expect(deps.secretChangeRequestDAL.findOne).toHaveBeenCalledWith({ approvalRequestId: "request-1" }, OWN_TX);
    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-1",
      { status: ApprovalRequestStatus.Closed },
      OWN_TX
    );
    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-1",
      { statusChangedByUserId: "approver-1" },
      OWN_TX
    );
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        action: ChangeRequestWebhookAction.Closed,
        approvalRequest: expect.objectContaining({ status: ApprovalRequestStatus.Closed }) as unknown,
        secretChangeRequest: expect.objectContaining({ statusChangedByUserId: "approver-1" }) as unknown,
        environment: "dev",
        environmentName: "Development",
        secretPath: "/app"
      })
    );
    expect(result).toMatchObject({
      id: "request-1",
      status: ApprovalRequestStatus.Closed,
      statusChangedByUserId: "approver-1",
      slug: "slug-1",
      hasMerged: false,
      projectId: "project-1"
    });
    expect(result).not.toHaveProperty("commits");
  });

  test("reopens a closed request", async () => {
    const { service, deps } = buildService();
    const closed = { ...APPROVAL_REQUEST, status: ApprovalRequestStatus.Closed };
    deps.approvalRequestDAL.findById.mockResolvedValue(closed);
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue(closed);

    await expect(setStatus(service, { status: RequestState.Open })).resolves.toMatchObject({
      status: ApprovalRequestStatus.Open
    });
    expect(deps.approvalPolicyDAL.findByIdForShare).toHaveBeenCalledWith("policy-1", OWN_TX);
    expect(deps.approvalPolicyDAL.findByIdForShare.mock.invocationCallOrder[0]).toBeLessThan(
      deps.approvalRequestDAL.findByIdForUpdate.mock.invocationCallOrder[0]
    );
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ action: ChangeRequestWebhookAction.Reopened })
    );
    expect(deps.folderDAL.lockFoldersForUpdate).toHaveBeenCalledWith([SECRET_CHANGE_REQUEST.folderId], OWN_TX);
    expect(deps.secretChangePolicyService.getSecretApprovalPolicy).toHaveBeenCalledWith(
      "project-1",
      "dev",
      "/app",
      OWN_TX
    );
  });

  test.each([
    ["another policy now covers the folder's path", { ...POLICY, id: "policy-2" }],
    ["no policy covers the folder's path any more", undefined]
  ])("refuses to reopen when %s", async (_, currentPolicy) => {
    const { service, deps } = buildService();
    const closed = { ...APPROVAL_REQUEST, status: ApprovalRequestStatus.Closed };
    deps.approvalRequestDAL.findById.mockResolvedValue(closed);
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue(closed);
    deps.folderDAL.findSecretPathByFolderIds.mockResolvedValue([
      { environmentSlug: "dev", environmentName: "Development", path: "/service" }
    ]);
    deps.secretChangePolicyService.getSecretApprovalPolicy.mockResolvedValueOnce(currentPolicy);

    await expect(setStatus(service, { status: RequestState.Open })).rejects.toMatchObject({
      name: "ReopenChangeRequestPolicyChanged",
      message: `This change request cannot be reopened because its folder is now at path "/service", which the change policy "${POLICY.name}" no longer covers. Create a new change request instead.`
    });
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("closes a request without checking the folder's policy", async () => {
    const { service, deps } = buildService();

    await setStatus(service);

    expect(deps.folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
    expect(deps.secretChangePolicyService.getSecretApprovalPolicy).not.toHaveBeenCalled();
  });

  test("refuses when the policy is deleted while the reopen waits on its lock", async () => {
    const { service, deps } = buildService();
    const closed = { ...APPROVAL_REQUEST, status: ApprovalRequestStatus.Closed };
    deps.approvalRequestDAL.findById.mockResolvedValue(closed);
    deps.approvalPolicyDAL.findByIdForShare.mockResolvedValueOnce(undefined);

    await expect(setStatus(service, { status: RequestState.Open })).rejects.toThrow("has been deleted");
    expect(deps.approvalRequestDAL.findByIdForUpdate).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("refuses when the locked request no longer belongs to the policy", async () => {
    const { service, deps } = buildService();
    const closed = { ...APPROVAL_REQUEST, status: ApprovalRequestStatus.Closed };
    deps.approvalRequestDAL.findById.mockResolvedValue(closed);
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValueOnce({ ...closed, policyId: null });

    await expect(setStatus(service, { status: RequestState.Open })).rejects.toThrow("has been deleted");
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("closes a request when the plan lacks secret approvals and refuses reopening one", async () => {
    const { service, deps } = buildService();
    deps.licenseService.setPlan("org-1", { secretApproval: false });

    await expect(setStatus(service, { status: RequestState.Open })).rejects.toThrow("plan restriction");
    expect(deps.approvalRequestDAL.findById).not.toHaveBeenCalled();

    await expect(setStatus(service)).resolves.toMatchObject({ status: ApprovalRequestStatus.Closed });
  });

  test("reads an unknown id or a request of another type as not found", async () => {
    const { service, deps } = buildService();

    deps.approvalRequestDAL.findById.mockResolvedValueOnce(null);
    await expect(setStatus(service)).rejects.toBeInstanceOf(NotFoundError);

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({ ...APPROVAL_REQUEST, type: ApprovalPolicyType.PamAccess });
    await expect(setStatus(service)).rejects.toBeInstanceOf(NotFoundError);
  });

  test("refuses a non-user actor and a request whose policy is gone", async () => {
    const { service, deps } = buildService();

    await expect(setStatus(service, { actor: ActorType.IDENTITY })).rejects.toThrow("Must be a user");

    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValueOnce(null);
    await expect(setStatus(service)).rejects.toThrow("has been deleted");
    expect(deps.approvalRequestDAL.transaction).not.toHaveBeenCalled();
  });

  test("lets a project admin, the requester and a group member change the status but not a stranger", async () => {
    const { service, deps, hasRole } = buildService();

    hasRole.mockReturnValueOnce(true);
    await expect(setStatus(service, { actorId: "outsider" })).resolves.toMatchObject({
      statusChangedByUserId: "outsider"
    });

    await expect(setStatus(service, { actorId: "user-1" })).resolves.toMatchObject({ statusChangedByUserId: "user-1" });

    deps.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg.mockResolvedValueOnce([{ groupId: "group-1" }]);
    await expect(setStatus(service, { actorId: "member-1" })).resolves.toMatchObject({
      statusChangedByUserId: "member-1"
    });

    await expect(setStatus(service, { actorId: "stranger" })).rejects.toBeInstanceOf(ForbiddenRequestError);
  });

  test("refuses a merged request and a request already in the requested status", async () => {
    const { service, deps } = buildService();

    deps.secretChangeRequestDAL.findOne.mockResolvedValueOnce({
      ...SECRET_CHANGE_REQUEST,
      hasMerged: true
    });
    await expect(setStatus(service)).rejects.toThrow("Approval request has been merged");

    await expect(setStatus(service, { status: RequestState.Open })).rejects.toThrow("Approval request is already open");

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(setStatus(service)).rejects.toThrow("Approval request is already closed");
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("gives up when the request changed between the checks and the lock", async () => {
    const { service, deps } = buildService();

    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(setStatus(service)).rejects.toThrow("Approval request is already closed");

    deps.secretChangeRequestDAL.findOne
      .mockResolvedValueOnce(SECRET_CHANGE_REQUEST)
      .mockResolvedValueOnce({ ...SECRET_CHANGE_REQUEST, hasMerged: true });
    await expect(setStatus(service)).rejects.toThrow("Approval request has been merged");
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("keeps the status change when the webhook cannot be queued or the folder is gone", async () => {
    const { service, deps } = buildService();

    queueChangeRequestWebhook.mockRejectedValueOnce(new Error("redis down"));
    await expect(setStatus(service)).resolves.toMatchObject({ status: ApprovalRequestStatus.Closed });

    deps.folderDAL.findSecretPathByFolderIds.mockResolvedValueOnce([]);
    await expect(setStatus(service)).resolves.toMatchObject({ status: ApprovalRequestStatus.Closed });
    expect(queueChangeRequestWebhook).toHaveBeenCalledTimes(1);
  });
});

describe("secretChangeRequest submitAutoApproval", () => {
  const submit = (service: ReturnType<typeof buildService>["service"], overrides: Record<string, unknown> = {}) =>
    service.submitAutoApproval(
      asActorContext({
        approvalId: "request-1",
        actor: ActorType.USER,
        actorId: "user-1",
        actorOrgId: "org-1",
        autoApprovalInputs: [TICKET_VALUE],
        ...overrides
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["submitAutoApproval"]>[0]
    );
  const buildAutoApprovalService = () => buildService({ storedAutoApproval: STORED_AUTO_APPROVAL });

  test("approves the request under the policy and request locks and leaves it open to merge", async () => {
    const { service, deps } = buildAutoApprovalService();

    const result = await submit(service);

    expect(deps.autoApprovalService.parseInputValues).toHaveBeenCalledWith({
      stored: STORED_AUTO_APPROVAL,
      values: [TICKET_VALUE],
      orgId: "org-1",
      projectId: "project-1"
    });
    expect(deps.autoApprovalService.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        stored: STORED_AUTO_APPROVAL,
        parsedInputs: [PARSED_TICKET],
        orgId: "org-1",
        projectId: "project-1",
        requesterId: "user-1",
        tx: PRIMARY,
        ctx: {
          requester: { email: null },
          request: {
            policyType: ApprovalPolicyType.SecretChange,
            policyName: "dev-policy",
            requester: { name: null, email: null },
            justification: null,
            duration: null,
            details: {
              environment: "dev",
              secretPath: "/app",
              changes: [{ secretKey: "NEW_KEY", operation: SecretOperations.Create }]
            }
          },
          changeRequestedAt: APPROVAL_REQUEST.createdAt
        }
      })
    );
    expect(deps.autoApprovalService.evaluate.mock.invocationCallOrder[0]).toBeLessThan(
      deps.approvalRequestDAL.transaction.mock.invocationCallOrder[0]
    );
    expect(deps.approvalPolicyDAL.findByIdForShare).toHaveBeenCalledWith("policy-1", OWN_TX);
    expect(deps.approvalRequestDAL.findByIdForUpdate).toHaveBeenCalledWith("request-1", OWN_TX);
    expect(deps.approvalPolicyDAL.findByIdForShare.mock.invocationCallOrder[0]).toBeLessThan(
      deps.approvalRequestDAL.findByIdForUpdate.mock.invocationCallOrder[0]
    );
    expect(deps.approvalRequestDAL.hasAutoApprovedRequestLinkingRecord).toHaveBeenCalledWith(
      {
        policyId: "policy-1",
        connectionId: "connection-1",
        subject: "submitted-ticket",
        stableId: "10001",
        recordId: "PAY-1"
      },
      OWN_TX
    );
    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-1",
      { autoApprovalEvidence: evidenceFor("rule-2"), autoApprovedAt: expect.any(Date) as Date },
      OWN_TX
    );
    expect(result).toMatchObject({
      projectId: "project-1",
      orgId: "org-1",
      isApproved: true,
      approval: { id: "request-1", status: ApprovalRequestStatus.Open, hasMerged: false, policyId: "policy-1" },
      autoApprovedAt: expect.any(Date) as Date,
      auditMetadata: {
        secretApprovalRequestId: "request-1",
        secretApprovalRequestSlug: "slug-1",
        isApproved: true,
        ruleId: "rule-2",
        ruleName: "Unused ticket",
        linkedRecords: [{ label: "Jira ticket", value: "PAY-1" }],
        conditions: ["Jira ticket was not used before"]
      }
    });
    expect(result.approval).not.toHaveProperty("autoApprovalEvidence");
  });

  test("answers the reuse check from auto-approved requests on the policy", async () => {
    const { service, deps } = buildAutoApprovalService();
    await submit(service);

    const { isRecordUsed } = deps.autoApprovalService.evaluate.mock.calls[0][0] as {
      isRecordUsed: (record: Record<string, string>) => Promise<boolean>;
    };
    const record = { connectionId: "connection-1", subject: "submitted-ticket", stableId: "10001", recordId: "PAY-1" };
    await isRecordUsed(record);
    expect(deps.approvalRequestDAL.hasAutoApprovedRequestLinkingRecord).toHaveBeenCalledWith(
      { policyId: "policy-1", ...record },
      PRIMARY
    );
  });

  test("keeps the request waiting for its approvers and stores why when no rule approves", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.autoApprovalService.evaluate.mockResolvedValue(evidenceFor(null));

    const result = await submit(service);

    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-1",
      { autoApprovalEvidence: evidenceFor(null) },
      OWN_TX
    );
    expect(deps.approvalRequestDAL.hasAutoApprovedRequestLinkingRecord).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      isApproved: false,
      autoApprovedAt: null,
      auditMetadata: {
        isApproved: false,
        ruleId: null,
        closestFailedRuleName: "Unused ticket",
        closestFailedRuleReason: "PAY-1 was already used for another request"
      }
    });
  });

  test("lets only the user who opened the request submit it", async () => {
    const { service, deps } = buildAutoApprovalService();
    await expect(submit(service, { actorId: "approver-1" })).rejects.toBeInstanceOf(ForbiddenRequestError);
    await expect(submit(service, { actor: ActorType.IDENTITY, actorId: "user-1" })).rejects.toBeInstanceOf(
      ForbiddenRequestError
    );
    await expect(submit(service, { actorOrgId: "org-2" })).rejects.toBeInstanceOf(NotFoundError);

    const byIdentity = { ...APPROVAL_REQUEST, requesterId: null, machineIdentityId: "identity-1" };
    deps.approvalRequestDAL.findById.mockResolvedValue(byIdentity);
    await expect(submit(service, { actor: ActorType.IDENTITY, actorId: "identity-1" })).rejects.toBeInstanceOf(
      ForbiddenRequestError
    );
    expect(deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
  });

  test("refuses a request that is closed, merged or already auto-approved before calling anything", async () => {
    const closed = buildAutoApprovalService();
    closed.deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(submit(closed.service)).rejects.toThrow("Only open secret approval requests can be auto-approved");

    const merged = buildAutoApprovalService();
    merged.deps.secretChangeRequestDAL.findOne.mockResolvedValue({ ...SECRET_CHANGE_REQUEST, hasMerged: true });
    await expect(submit(merged.service)).rejects.toThrow("already been merged");

    const approved = buildAutoApprovalService();
    approved.deps.approvalRequestDAL.findById.mockResolvedValue({ ...APPROVAL_REQUEST, autoApprovedAt: new Date() });
    await expect(submit(approved.service)).rejects.toThrow("already auto-approved");

    [closed, merged, approved].forEach(({ deps }) => {
      expect(deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
      expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    });
  });

  test("refuses a request an approver rejected before calling anything", async () => {
    const { service, deps } = buildService({
      storedAutoApproval: STORED_AUTO_APPROVAL,
      requestSteps: [{ ...REQUEST_STEP, approvals: [REJECTED_REVIEW] }]
    });

    await expect(submit(service)).rejects.toThrow("An approver rejected this secret approval request");
    expect(deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses when an approver rejected the request between the checks and the lock", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.approvalRequestDAL.findStepsByRequestId
      .mockResolvedValueOnce([REQUEST_STEP])
      .mockResolvedValueOnce([{ ...REQUEST_STEP, approvals: [REJECTED_REVIEW] }]);

    await expect(submit(service)).rejects.toThrow("An approver rejected this secret approval request");
    expect(deps.approvalRequestDAL.findStepsByRequestId).toHaveBeenNthCalledWith(2, "request-1", OWN_TX);
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses a request a check already left to its approvers before calling anything", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovalEvidence: evidenceFor(null)
    });

    await expect(submit(service)).rejects.toThrow(
      "already checked against its auto-approval rules and none approved it, so it needs a review from its approvers"
    );
    expect(deps.autoApprovalService.parseInputValues).not.toHaveBeenCalled();
    expect(deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses when another check stored its result between the checks and the lock", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovalEvidence: evidenceFor(null)
    });

    await expect(submit(service)).rejects.toThrow("already checked against its auto-approval rules");
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses a request whose policy is gone or has no auto-approval rules", async () => {
    const gone = buildService({ policy: null });
    await expect(submit(gone.service)).rejects.toThrow("has been deleted");

    const noRules = buildService();
    await expect(submit(noRules.service)).rejects.toThrow(
      "Secret approval policy 'dev-policy' has no auto-approval rules"
    );
    expect(noRules.deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
  });

  test("refuses when the approving rule was removed while the request was being checked", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.autoApprovalService.findByPolicyIds
      .mockResolvedValueOnce(new Map([["policy-1", STORED_AUTO_APPROVAL]]))
      .mockResolvedValueOnce(new Map([["policy-1", { inputs: [], rules: [TICKETLESS_RULE] }]]));

    await expect(submit(service)).rejects.toThrow("changed while this request was being checked");
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses when another request claimed the ticket first", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.approvalRequestDAL.hasAutoApprovedRequestLinkingRecord.mockResolvedValue(true);

    await expect(submit(service)).rejects.toThrow("Jira ticket PAY-1 was just used for another request");
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  test("checks the rules that need no form field when the opener submits none", async () => {
    const { service, deps } = buildAutoApprovalService();
    deps.autoApprovalService.parseInputValues.mockResolvedValue([]);

    const result = await submit(service, { autoApprovalInputs: [] });

    expect(deps.autoApprovalService.parseInputValues).toHaveBeenCalledWith(expect.objectContaining({ values: [] }));
    expect(deps.autoApprovalService.evaluate).toHaveBeenCalledWith(expect.objectContaining({ parsedInputs: [] }));
    expect(result).toMatchObject({ isApproved: true, autoApprovedAt: expect.any(Date) as Date });
  });

  test("refuses a submission without a form field when every rule reads one, before calling anything", async () => {
    const { service, deps } = buildService({ storedAutoApproval: STORED_AUTO_APPROVAL, hasRuleWithoutInputs: false });

    await expect(submit(service, { autoApprovalInputs: [{ ...TICKET_VALUE, value: "" }] })).rejects.toThrow(
      "checks a request form field, such as a Jira ticket. Enter one and submit again."
    );
    expect(deps.autoApprovalService.parseInputValues).not.toHaveBeenCalled();
    expect(deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
  });

  test("refuses a malformed value or a caller that did not open the request before checking any rule", async () => {
    const malformed = buildAutoApprovalService();
    malformed.deps.autoApprovalService.parseInputValues.mockRejectedValue(
      new BadRequestError({ message: "Enter a Jira issue key such as PAY-123" })
    );
    await expect(submit(malformed.service)).rejects.toThrow("Enter a Jira issue key");

    const stranger = buildAutoApprovalService();
    await expect(submit(stranger.service, { actorId: "approver-1" })).rejects.toBeInstanceOf(ForbiddenRequestError);

    [malformed, stranger].forEach(({ deps }) => {
      expect(deps.autoApprovalService.evaluate).not.toHaveBeenCalled();
      expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    });
  });

  test("refuses when the request was closed or its policy deleted between the checks and the lock", async () => {
    const closed = buildAutoApprovalService();
    closed.deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    await expect(submit(closed.service)).rejects.toBeInstanceOf(BadRequestError);
    expect(closed.deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();

    const deleted = buildAutoApprovalService();
    deleted.deps.approvalPolicyDAL.findByIdForShare.mockResolvedValue(undefined);
    await expect(submit(deleted.service)).rejects.toThrow("has been deleted");
    expect(deleted.deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("secretChangeRequest getSecretApprovalDetails", () => {
  const DETAIL_COMMIT = {
    id: "commit-1",
    op: SecretOperations.Update,
    key: "NEW_KEY",
    version: 2,
    secretId: "secret-1",
    encryptedValue: Buffer.from("new"),
    encryptedComment: null,
    skipMultilineEncoding: null,
    secretMetadata: null,
    tags: [{ id: "tag-1", name: "t", slug: "t", color: "red" }],
    secret: {
      id: "secret-1",
      version: 1,
      key: "NEW_KEY",
      encryptedValue: Buffer.from("live"),
      encryptedComment: null,
      isRotatedSecret: false,
      rotationId: null
    },
    secretVersion: undefined,
    oldSecretMetadata: []
  };
  const reviewedStep = {
    ...REQUEST_STEP,
    approvals: [
      {
        id: "approval-1",
        stepId: "step-1",
        approverUserId: "approver-1",
        decision: ApprovalRequestApprovalDecision.Approved,
        comment: null,
        createdAt: REVIEW_CREATED_AT
      }
    ]
  };

  const details = (service: ReturnType<typeof buildService>["service"], overrides: Record<string, unknown> = {}) =>
    service.getSecretApprovalDetails(
      asActorContext({
        id: "request-1",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1",
        ...overrides
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["getSecretApprovalDetails"]>[0]
    );

  const buildDetailsService = (overrides: Parameters<typeof buildService>[0] = {}) => {
    const built = buildService({ requestSteps: [reviewedStep], ...overrides });
    built.deps.secretChangeRequestDAL.findBySecretChangeIdBridgeSecretV2.mockResolvedValue([DETAIL_COMMIT]);
    built.deps.secretChangeRequestDAL.findOne.mockResolvedValue({
      ...SECRET_CHANGE_REQUEST,
      statusChangedByUserId: "user-1"
    });
    return built;
  };

  test("returns the request with its policy, people and decrypted commits for an eligible approver", async () => {
    const { service, deps } = buildDetailsService();

    const result = await details(service);

    expect(deps.licenseService.getPlan).not.toHaveBeenCalled();
    expect(deps.userGroupMembershipDAL.find).toHaveBeenCalledWith({ $in: { groupId: ["group-1"] } });
    expect(deps.membershipUserDAL.find).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeOrgId: "org-1",
        $in: { actorUserId: expect.arrayContaining(["approver-1", "user-1"]) as string[] }
      })
    );
    expect(result).toMatchObject({
      id: "request-1",
      projectId: "project-1",
      environment: "dev",
      secretPath: "/app",
      slug: "slug-1",
      policy: {
        id: "policy-1",
        name: "dev-policy",
        enforcementLevel: "hard",
        allowedSelfApprovals: true,
        deletedAt: null,
        approvers: [{ userId: "approver-1", email: "approver@example.com", isOrgMembershipActive: true }],
        bypassers: []
      },
      statusChangedByUser: { userId: "user-1", username: "alice" },
      committerUser: { userId: "user-1", email: "alice@example.com", firstName: "Alice" },
      committerIdentity: null,
      reviewers: [
        {
          userId: "approver-1",
          status: ApprovalRequestApprovalDecision.Approved,
          comment: "",
          createdAt: REVIEW_CREATED_AT,
          isOrgMembershipActive: true
        }
      ],
      commits: [
        {
          id: "commit-1",
          secretKey: "NEW_KEY",
          op: SecretOperations.Update,
          secretValueHidden: false,
          secretValue: "plain:new",
          secret: { id: "secret-1", secretValue: "plain:live", secretValueHidden: false }
        }
      ]
    });
    expect(result.policy.approvers[0]).not.toHaveProperty("isOrgMembershipActive", null);
  });

  test("returns the auto-approval outcome only to approvers and project admins, hiding the AI from the requester", async () => {
    const aiEvidence = {
      ...evidenceFor(null),
      rules: [
        {
          id: "rule-3",
          name: "AI review",
          passed: false,
          conditions: [
            {
              id: "condition-3",
              connectionId: null,
              subject: "ai",
              constraint: "approves",
              values: [],
              description: "AI approves",
              passed: false,
              reason: "The change touches production credentials",
              ai: null
            }
          ]
        }
      ]
    };
    const { service, deps, hasRole } = buildDetailsService();
    deps.approvalRequestDAL.findById.mockResolvedValue({ ...APPROVAL_REQUEST, autoApprovalEvidence: aiEvidence });

    const forApprover = await details(service);
    expect(forApprover).not.toHaveProperty("autoApprovalEvidence");
    expect(forApprover.autoApproval).toMatchObject({
      approvedAt: null,
      rules: [{ id: "rule-3", conditions: [{ reason: "The change touches production credentials" }] }]
    });

    const forRequester = await details(service, { actorId: "user-1" });
    expect(forRequester.autoApproval).toBeUndefined();
    expect(forRequester).not.toHaveProperty("autoApprovedAt");

    hasRole.mockReturnValue(true);
    expect((await details(service, { actorId: "admin-1" })).autoApproval).toMatchObject({
      rules: [{ id: "rule-3", conditions: [{ reason: "The change touches production credentials" }] }]
    });
    expect((await details(service, { actorId: "user-1" })).autoApproval).toMatchObject({
      rules: [{ id: "rule-3", conditions: [{ reason: null }] }]
    });

    hasRole.mockReturnValue(false);
    const readerPermission: Record<string, unknown> = { can: vi.fn().mockReturnValue(true), hasRole };
    readerPermission.toAbility = () => readerPermission;
    deps.secretsPermissionService.getSecretsPermission.mockResolvedValue({
      permission: readerPermission,
      folderGrants: FolderGrants.none()
    });
    expect((await details(service, { actorId: "reader-1" })).autoApproval).toBeUndefined();

    const approvedAt = new Date("2026-03-01");
    deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovalEvidence: evidenceFor("rule-2"),
      autoApprovedAt: approvedAt
    });
    expect((await details(service, { actorId: "reader-1" })).autoApproval).toEqual({
      approvedAt,
      approvedByRuleId: null,
      inputs: [],
      rules: []
    });

    deps.approvalRequestDAL.findById.mockResolvedValue(APPROVAL_REQUEST);
    expect((await details(service)).autoApproval).toBeUndefined();

    const requesterApproves = buildDetailsService({
      requestSteps: [{ ...REQUEST_STEP, approvers: [{ type: ApproverType.User, id: "user-1" }] }]
    });
    requesterApproves.deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovalEvidence: aiEvidence
    });
    expect((await details(requesterApproves.service, { actorId: "user-1" })).autoApproval).toMatchObject({
      rules: [{ id: "rule-3", conditions: [{ reason: null }] }]
    });
  });

  test("lets only the user who opened the request submit it, listing the form fields for them alone", async () => {
    const { service, deps } = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL });

    const forRequester = await details(service, { actorId: "user-1" });
    expect(deps.autoApprovalService.getInputDetails).toHaveBeenCalledWith(STORED_AUTO_APPROVAL);
    expect(forRequester).toMatchObject({
      canSubmitAutoApproval: true,
      autoApprovalInputs: [TICKET_INPUT_DETAILS],
      policy: { isAutoApprovalInputRequired: false }
    });

    deps.autoApprovalService.getInputDetails.mockClear();
    const forApprover = await details(service);
    expect(deps.autoApprovalService.getInputDetails).not.toHaveBeenCalled();
    expect(forApprover).toMatchObject({
      canSubmitAutoApproval: false,
      autoApprovalInputs: [],
      policy: { isAutoApprovalInputRequired: false }
    });
  });

  test("asks the opener for a form field only when every rule reads one", async () => {
    const inputsOnly = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL, hasRuleWithoutInputs: false });

    expect(await details(inputsOnly.service, { actorId: "user-1" })).toMatchObject({
      canSubmitAutoApproval: true,
      policy: { isAutoApprovalInputRequired: true }
    });
  });

  test("offers no second check once one stored its result, and says whether it failed", async () => {
    const failed = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    failed.deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovalEvidence: evidenceFor(null)
    });
    expect(await details(failed.service, { actorId: "user-1" })).toMatchObject({
      canSubmitAutoApproval: false,
      hasFailedAutoApproval: true,
      autoApprovalInputs: []
    });
    expect((await details(failed.service)).hasFailedAutoApproval).toBe(true);

    const approved = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    approved.deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      autoApprovalEvidence: evidenceFor("rule-2"),
      autoApprovedAt: new Date()
    });
    expect(await details(approved.service, { actorId: "user-1" })).toMatchObject({
      canSubmitAutoApproval: false,
      hasFailedAutoApproval: false
    });

    const unchecked = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    expect((await details(unchecked.service, { actorId: "user-1" })).hasFailedAutoApproval).toBe(false);
  });

  test("offers no submission for a request without rules, closed, auto-approved or rejected", async () => {
    const noRules = buildDetailsService();

    const closed = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    closed.deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });

    const approved = buildDetailsService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    approved.deps.approvalRequestDAL.findById.mockResolvedValue({ ...APPROVAL_REQUEST, autoApprovedAt: new Date() });

    const rejected = buildDetailsService({
      storedAutoApproval: STORED_AUTO_APPROVAL,
      requestSteps: [
        {
          ...reviewedStep,
          approvals: [{ ...reviewedStep.approvals[0], decision: ApprovalRequestApprovalDecision.Rejected }]
        }
      ]
    });

    for await (const { service } of [noRules, closed, approved, rejected]) {
      expect(await details(service, { actorId: "user-1" })).toMatchObject({
        canSubmitAutoApproval: false,
        autoApprovalInputs: [],
        policy: { isAutoApprovalInputRequired: false }
      });
    }
  });

  test("refuses a service token and reads an unknown id or a missing folder as not found", async () => {
    const { service, deps } = buildDetailsService();

    await expect(details(service, { actor: ActorType.SERVICE })).rejects.toThrow("Cannot use service token");

    deps.approvalRequestDAL.findById.mockResolvedValueOnce(null);
    await expect(details(service)).rejects.toBeInstanceOf(NotFoundError);

    deps.folderDAL.findSecretPathByFolderIds.mockResolvedValueOnce([]);
    await expect(details(service)).rejects.toBeInstanceOf(NotFoundError);
  });

  test("lets the read permission, an admin, the requester, the requesting identity or a group member in", async () => {
    const { service, deps, hasRole } = buildDetailsService();

    await expect(details(service, { actorId: "stranger" })).rejects.toBeInstanceOf(ForbiddenRequestError);

    deps.secretsPermissionService.getSecretsPermission.mockResolvedValueOnce({
      permission: {
        can: vi.fn().mockReturnValue(true),
        hasRole,
        toAbility() {
          return this;
        }
      },
      folderGrants: FolderGrants.none()
    });
    await expect(details(service, { actorId: "stranger" })).resolves.toMatchObject({ id: "request-1" });

    hasRole.mockReturnValueOnce(true);
    await expect(details(service, { actorId: "stranger" })).resolves.toMatchObject({ id: "request-1" });

    await expect(details(service, { actorId: "user-1" })).resolves.toMatchObject({ id: "request-1" });

    deps.approvalRequestDAL.findById.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      requesterId: null,
      machineIdentityId: "identity-1",
      requesterName: "Deploy bot"
    });
    await expect(details(service, { actor: ActorType.IDENTITY, actorId: "identity-1" })).resolves.toMatchObject({
      committerUser: null,
      committerIdentity: { identityId: "identity-1", name: "Deploy bot" }
    });

    deps.userGroupMembershipDAL.find.mockResolvedValueOnce([{ groupId: "group-1", userId: "member-1" }]);
    await expect(details(service, { actorId: "member-1" })).resolves.toMatchObject({ id: "request-1" });
  });

  test("masks the values once the request is closed for an approver without read access", async () => {
    const { service, deps } = buildDetailsService();
    deps.approvalRequestDAL.findById.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });

    const result = await details(service);

    expect(result.commits[0]).toMatchObject({
      secretValueHidden: true,
      secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK
    });
  });

  test("reports the approvals the request requires, not the policy's current count", async () => {
    const { service, deps } = buildDetailsService({ requestSteps: [{ ...reviewedStep, requiredApprovals: 2 }] });
    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValue({
      ...POLICY,
      approvals: 3
    });

    const result = await details(service);

    expect(result.policy.approvals).toBe(2);
  });

  test("still answers when the policy was deleted and when the requesting user is gone", async () => {
    const { service, deps } = buildDetailsService();
    deps.approvalRequestDAL.findById.mockResolvedValueOnce({
      ...APPROVAL_REQUEST,
      policyId: null,
      requesterId: "ghost-1",
      requesterEmail: "ghost@example.com",
      requesterName: "Ghost"
    });

    const result = await details(service);

    expect(deps.secretChangePolicyService.findSecretChangePolicyById).not.toHaveBeenCalled();
    expect(result.policyId).toBeNull();
    expect(result.policy).toMatchObject({
      id: "",
      approvals: 1,
      deletedAt: expect.any(Date) as Date,
      approvers: [{ userId: "approver-1" }]
    });
    expect(result.committerUser).toEqual({
      userId: "ghost-1",
      email: "ghost@example.com",
      username: "ghost@example.com",
      firstName: "Ghost",
      lastName: null
    });
  });
});

describe("secretChangeRequest getSecretApprovals and requestCount", () => {
  const LIST_ROW = {
    ...APPROVAL_REQUEST,
    requesterName: "Alice Smith",
    requesterEmail: "alice@example.com",
    machineIdentityId: null,
    secretChangeId: "change-1",
    folderId: "folder-1",
    slug: "slug-1",
    hasMerged: false,
    conflicts: null,
    commitMessage: "msg",
    bypassReason: null,
    statusChangedByUserId: null,
    environment: "dev",
    environmentName: "Development",
    policyName: "dev-policy",
    policyEnforcementLevel: "soft",
    policyConstraints: { constraints: { allowedSelfApprovals: false } },
    policySecretPath: "/app",
    committerUserEmail: "alice@example.com",
    committerUserUsername: "alice",
    committerUserFirstName: "Alice",
    committerUserLastName: "Smith",
    committerIdentityName: null
  };
  const filter = { projectId: "project-1", userId: "approver-1", limit: 20, offset: 0 };
  const listDto = asActorContext({
    actor: ActorType.USER,
    actorId: "approver-1",
    actorOrgId: "org-1",
    projectId: "project-1"
  }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["getSecretApprovals"]>[0];
  const serviceTokenDto = asActorContext({
    actor: ActorType.SERVICE,
    actorId: "token-1",
    projectId: "project-1"
  }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["getSecretApprovals"]>[0];

  test("hydrates the page in batches and maps it onto the list shape", async () => {
    const { service, deps } = buildService({
      requestSteps: [
        {
          ...REQUEST_STEP,
          requiredApprovals: 2,
          approvals: [
            {
              id: "approval-1",
              stepId: "step-1",
              approverUserId: "approver-1",
              decision: ApprovalRequestApprovalDecision.Approved
            }
          ]
        }
      ]
    });
    deps.secretChangeRequestDAL.findByProjectId.mockResolvedValue({ rows: [LIST_ROW], totalCount: 5 });
    deps.secretChangeRequestDAL.findCommitsBySecretChangeIds.mockResolvedValue([
      { id: "commit-1", op: "create", secretId: null, secretChangeId: "change-1" }
    ]);
    deps.approvalPolicyDAL.findBypassersByPolicyIds.mockResolvedValue({
      "policy-1": [{ type: ApproverType.Group, id: "group-2" }]
    });
    deps.userGroupMembershipDAL.find.mockResolvedValue([
      { groupId: "group-1", userId: "member-1" },
      { groupId: "group-1", userId: "approver-1" },
      { groupId: "group-2", userId: "bypasser-1" }
    ]);

    deps.folderDAL.findSecretPathByFolderIds.mockResolvedValue([{ id: "folder-1", path: "/app" }]);

    const result = await service.getSecretApprovals(listDto);

    expect(deps.secretChangeRequestDAL.findByProjectId).toHaveBeenCalledWith(filter);
    expect(deps.folderDAL.findSecretPathByFolderIds).toHaveBeenCalledWith("project-1", ["folder-1"]);
    expect(deps.approvalRequestDAL.findStepsByRequestIds).toHaveBeenCalledWith(["request-1"]);
    expect(deps.secretChangeRequestDAL.findCommitsBySecretChangeIds).toHaveBeenCalledWith(["change-1"]);
    expect(deps.approvalPolicyDAL.findBypassersByPolicyIds).toHaveBeenCalledWith(["policy-1"]);
    expect(deps.userGroupMembershipDAL.find).toHaveBeenCalledWith({
      $in: { groupId: expect.arrayContaining(["group-1", "group-2"]) as string[] }
    });
    expect(result.totalCount).toBe(5);
    expect(result.approvals).toHaveLength(1);
    expect(result.approvals[0]).toMatchObject({
      id: "request-1",
      projectId: "project-1",
      environment: "dev",
      environmentName: "Development",
      status: ApprovalRequestStatus.Open,
      slug: "slug-1",
      commitMessage: "msg",
      committerUserId: "user-1",
      policy: {
        id: "policy-1",
        name: "dev-policy",
        approvals: 2,
        secretPath: "/app",
        enforcementLevel: "soft",
        allowedSelfApprovals: false,
        deletedAt: null,
        approvers: [{ userId: "approver-1" }, { userId: "member-1" }],
        bypassers: [{ userId: "bypasser-1" }]
      },
      committerUser: { userId: "user-1", email: "alice@example.com", username: "alice", firstName: "Alice" },
      committerIdentity: null,
      reviewers: [{ userId: "approver-1", status: ApprovalRequestApprovalDecision.Approved }],
      commits: [{ op: "create", secretId: null }],
      approvers: [{ userId: "approver-1" }, { userId: "member-1" }],
      bypassers: [{ userId: "bypasser-1" }],
      secretPath: "/app",
      canSubmitAutoApproval: false
    });
    expect(deps.autoApprovalService.findByPolicyIds).not.toHaveBeenCalled();
  });

  const openerListDto = asActorContext({
    actor: ActorType.USER,
    actorId: "user-1",
    actorOrgId: "org-1",
    projectId: "project-1"
  }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["getSecretApprovals"]>[0];

  test("lets the opener submit an open request whose policy has auto-approval rules", async () => {
    const { service, deps } = buildService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    deps.secretChangeRequestDAL.findByProjectId.mockResolvedValue({
      rows: [LIST_ROW, { ...LIST_ROW, id: "request-2", requesterId: "user-2" }],
      totalCount: 2
    });

    const result = await service.getSecretApprovals(openerListDto);

    expect(deps.autoApprovalService.findByPolicyIds).toHaveBeenCalledWith(["policy-1"]);
    expect(result.approvals.map((approval) => approval.canSubmitAutoApproval)).toEqual([true, false]);
  });

  test.each([
    ["already auto-approved", { autoApprovedAt: new Date("2026-02-01") }],
    ["already checked", { autoApprovalEvidence: { approvedByRuleId: null, inputs: [], rules: [] } }],
    ["closed", { status: ApprovalRequestStatus.Closed }],
    ["merged", { hasMerged: true }],
    ["opened by a machine identity", { requesterId: null, machineIdentityId: "identity-1" }]
  ])("does not offer auto-approval on a request that is %s", async (_label, overrides) => {
    const { service, deps } = buildService({ storedAutoApproval: STORED_AUTO_APPROVAL });
    deps.secretChangeRequestDAL.findByProjectId.mockResolvedValue({
      rows: [{ ...LIST_ROW, ...overrides }],
      totalCount: 1
    });

    const result = await service.getSecretApprovals(openerListDto);

    expect(result.approvals[0].canSubmitAutoApproval).toBe(false);
  });

  test("does not offer auto-approval on a rejected request or under a policy without rules", async () => {
    const rejected = buildService({
      storedAutoApproval: STORED_AUTO_APPROVAL,
      requestSteps: [{ ...REQUEST_STEP, approvals: [REJECTED_REVIEW] }]
    });
    rejected.deps.secretChangeRequestDAL.findByProjectId.mockResolvedValue({ rows: [LIST_ROW], totalCount: 1 });
    expect((await rejected.service.getSecretApprovals(openerListDto)).approvals[0].canSubmitAutoApproval).toBe(false);

    const withoutRules = buildService();
    withoutRules.deps.secretChangeRequestDAL.findByProjectId.mockResolvedValue({ rows: [LIST_ROW], totalCount: 1 });
    expect((await withoutRules.service.getSecretApprovals(openerListDto)).approvals[0].canSubmitAutoApproval).toBe(
      false
    );
  });

  test("lists every request for a caller who can read all secret approval requests", async () => {
    const { service, deps } = buildService();
    deps.secretsPermissionService.getSecretsPermission.mockResolvedValueOnce({
      permission: { can: vi.fn().mockReturnValue(true) },
      folderGrants: FolderGrants.none()
    });

    await service.getSecretApprovals(listDto);

    expect(deps.secretChangeRequestDAL.findByProjectId).toHaveBeenCalledWith({ ...filter, userId: undefined });
  });

  test("refuses a service token before reading anything", async () => {
    const { service, deps } = buildService();

    await expect(service.getSecretApprovals(serviceTokenDto)).rejects.toThrow("Cannot use service token");
    await expect(service.requestCount(serviceTokenDto)).rejects.toThrow("Cannot use service token");
    expect(deps.secretsPermissionService.getSecretsPermission).not.toHaveBeenCalled();
  });

  test("marks a request whose policy is gone and skips the follow-up reads on an empty page", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findByProjectId.mockResolvedValueOnce({
      rows: [{ ...LIST_ROW, policyId: null, policyName: null, policySecretPath: null }],
      totalCount: 1
    });

    const result = await service.getSecretApprovals(listDto);
    expect(deps.approvalPolicyDAL.findBypassersByPolicyIds).toHaveBeenCalledWith([]);
    expect(result.approvals[0].policyId).toBeNull();
    expect(result.approvals[0].policy).toMatchObject({ id: "", approvals: 1, deletedAt: expect.any(Date) as Date });

    deps.approvalRequestDAL.findStepsByRequestIds.mockClear();
    await expect(service.getSecretApprovals(listDto)).resolves.toEqual({ approvals: [], totalCount: 0 });
    expect(deps.approvalRequestDAL.findStepsByRequestIds).not.toHaveBeenCalled();
  });

  test("counts through the DAL with the caller's access filter", async () => {
    const { service, deps } = buildService();

    await expect(service.requestCount({ ...listDto, policyId: "policy-1" })).resolves.toEqual({ open: 2, closed: 1 });
    expect(deps.secretChangeRequestDAL.countByProjectId).toHaveBeenCalledWith("project-1", "approver-1", "policy-1");
  });
});

describe("secretChangeRequest createSecretApprovalRequestV2Bridge", () => {
  const CREATE_DTO = {
    policy: { id: "policy-1" },
    folderId: "folder-1",
    actor: ActorType.USER,
    actorId: "user-1",
    isReplicated: true,
    commitMessage: "moved",
    commits: [
      { op: SecretOperations.Create, key: "NEW_KEY", encryptedValue: Buffer.from("v"), tagIds: ["tag-1"] },
      { op: SecretOperations.Delete, key: "OLD_KEY", secretId: "secret-2", secretVersion: "version-2" }
    ]
  };

  beforeEach(() => {
    resolveRequester.mockReset().mockResolvedValue(REQUESTER);
    runSecretChangeRequestSideEffects.mockClear();
  });

  const create = (service: ReturnType<typeof buildService>["service"], tx?: Knex) =>
    service.createSecretApprovalRequestV2Bridge(
      CREATE_DTO as unknown as Parameters<
        ReturnType<typeof buildService>["service"]["createSecretApprovalRequestV2Bridge"]
      >[0],
      tx
    );

  test("writes the request envelope, change row, commits and tags in the caller's transaction", async () => {
    const { service, deps } = buildService();
    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValue({
      ...POLICY,
      projectId: "project-1"
    });

    const result = await create(service, CALLER_TX);

    expect(deps.approvalRequestDAL.transaction).not.toHaveBeenCalled();
    expect(deps.secretChangePolicyService.findSecretChangePolicyById).toHaveBeenCalledWith("policy-1", CALLER_TX);
    expect(deps.projectDAL.findById).toHaveBeenCalledWith("project-1", CALLER_TX);
    expect(resolveRequester).toHaveBeenCalledWith(ActorType.USER, "user-1", CALLER_TX);
    expect(deps.approvalRequestDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        organizationId: "org-1",
        policyId: "policy-1",
        type: ApprovalPolicyType.SecretChange,
        status: ApprovalRequestStatus.Open,
        requesterId: "user-1"
      }),
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalRequestId: "request-1",
        folderId: "folder-1",
        hasMerged: false,
        commitMessage: "moved",
        isReplicated: true
      }),
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.insertV2Bridge).toHaveBeenCalledWith(
      [
        expect.objectContaining({ key: "NEW_KEY", op: SecretOperations.Create, secretChangeId: "change-1" }),
        expect.objectContaining({ key: "OLD_KEY", op: SecretOperations.Delete, secretChangeId: "change-1" })
      ],
      CALLER_TX
    );
    const [insertedCommits] = deps.secretChangeRequestDAL.insertV2Bridge.mock.calls[0];
    expect(insertedCommits[0]).not.toHaveProperty("tagIds");
    expect(deps.secretChangeRequestDAL.insertApprovalSecretV2Tags).toHaveBeenCalledWith(
      [{ secretId: "commit-0", tagId: "tag-1" }],
      CALLER_TX
    );
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      id: "request-1",
      policyId: "policy-1",
      status: ApprovalRequestStatus.Open,
      folderId: "folder-1",
      isReplicated: true,
      committerUserId: "user-1",
      commits: [expect.objectContaining({ key: "NEW_KEY" }), expect.objectContaining({ key: "OLD_KEY" })]
    });
  });

  test("opens its own transaction when the caller has none and skips the tag insert without tags", async () => {
    const { service, deps } = buildService();
    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValue({
      ...POLICY,
      projectId: "project-1"
    });

    await service.createSecretApprovalRequestV2Bridge({
      ...CREATE_DTO,
      commits: [{ op: SecretOperations.Delete, key: "OLD_KEY", secretId: "secret-2" }]
    } as unknown as Parameters<ReturnType<typeof buildService>["service"]["createSecretApprovalRequestV2Bridge"]>[0]);

    expect(deps.approvalRequestDAL.transaction).toHaveBeenCalledTimes(1);
    expect(deps.secretChangeRequestDAL.create).toHaveBeenCalledWith(expect.anything(), OWN_TX);
    expect(deps.secretChangeRequestDAL.insertApprovalSecretV2Tags).not.toHaveBeenCalled();
  });

  test("keeps the tags of every commit that shares a key, as the legacy system does", async () => {
    const { service, deps } = buildService();
    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValue({
      ...POLICY,
      projectId: "project-1"
    });

    await service.createSecretApprovalRequestV2Bridge(
      {
        ...CREATE_DTO,
        commits: [
          { op: SecretOperations.Delete, key: "KEY", secretId: "secret-1", tagIds: ["tag-1"] },
          { op: SecretOperations.Create, key: "KEY", encryptedValue: Buffer.from("v"), tagIds: ["tag-2"] }
        ]
      } as unknown as Parameters<ReturnType<typeof buildService>["service"]["createSecretApprovalRequestV2Bridge"]>[0],
      CALLER_TX
    );

    expect(deps.secretChangeRequestDAL.insertApprovalSecretV2Tags).toHaveBeenCalledWith(
      [
        { secretId: "commit-0", tagId: "tag-1" },
        { secretId: "commit-0", tagId: "tag-2" }
      ],
      CALLER_TX
    );
  });

  test("writes nothing when the policy is gone or has no approval step", async () => {
    const { service, deps } = buildService({ steps: [] });
    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValueOnce(null);
    await expect(create(service, CALLER_TX)).rejects.toBeInstanceOf(NotFoundError);

    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValueOnce({
      ...POLICY,
      projectId: "project-1"
    });
    await expect(create(service, CALLER_TX)).rejects.toThrow("has no approval step configured");
    expect(deps.approvalRequestDAL.create).not.toHaveBeenCalled();
  });

  test("refuses a value over the size limit when the request is opened, not only at merge, and never a delete", async () => {
    Object.assign(sizeLimitConfig, { isCloud: true, SECRET_SIZE_LIMIT_MODE: "enforce" });
    try {
      const { service, deps } = buildService();
      const oversized = Buffer.alloc(31 + 101);
      await expect(
        service.createSecretApprovalRequestV2Bridge(
          {
            ...CREATE_DTO,
            isReplicated: false,
            commits: [{ op: SecretOperations.Create, key: "BIG", encryptedValue: oversized }]
          } as unknown as Parameters<
            ReturnType<typeof buildService>["service"]["createSecretApprovalRequestV2Bridge"]
          >[0],
          CALLER_TX
        )
      ).rejects.toThrow("The value of secret 'BIG'");
      expect(deps.approvalRequestDAL.create).not.toHaveBeenCalled();

      await expect(
        service.createSecretApprovalRequestV2Bridge(
          {
            ...CREATE_DTO,
            isReplicated: false,
            commits: [
              { op: SecretOperations.Delete, key: "BIG", encryptedValue: oversized, secretId: "s", secretVersion: "v" }
            ]
          } as unknown as Parameters<
            ReturnType<typeof buildService>["service"]["createSecretApprovalRequestV2Bridge"]
          >[0],
          CALLER_TX
        )
      ).resolves.toMatchObject({ id: "request-1" });
    } finally {
      Object.assign(sizeLimitConfig, { isCloud: false, SECRET_SIZE_LIMIT_MODE: "off" });
    }
  });

  test("opens a replicated request whatever its values' size, since they copy secrets already checked", async () => {
    Object.assign(sizeLimitConfig, { isCloud: true, SECRET_SIZE_LIMIT_MODE: "enforce" });
    try {
      const { service } = buildService();
      await expect(
        service.createSecretApprovalRequestV2Bridge(
          {
            ...CREATE_DTO,
            isReplicated: true,
            commits: [{ op: SecretOperations.Create, key: "BIG", encryptedValue: Buffer.alloc(31 + 101) }]
          } as unknown as Parameters<
            ReturnType<typeof buildService>["service"]["createSecretApprovalRequestV2Bridge"]
          >[0],
          CALLER_TX
        )
      ).resolves.toMatchObject({ id: "request-1" });
    } finally {
      Object.assign(sizeLimitConfig, { isCloud: false, SECRET_SIZE_LIMIT_MODE: "off" });
    }
  });
});

describe("secretChangeRequest createSecretApprovalSideEffects", () => {
  const SIDE_EFFECTS_DTO = {
    secretApprovalRequest: { id: "request-1", policyId: "policy-1", commits: [{ id: "commit-1" }] },
    projectId: "project-1",
    environment: "dev",
    secretPath: "/app",
    secretKeys: ["NEW_KEY"],
    actor: ActorType.USER,
    actorId: "user-1",
    actorOrgId: "org-1"
  };

  beforeEach(() => {
    runSecretChangeRequestSideEffects.mockClear();
  });

  test("runs the bridge side effects for the stored request through the caller's transaction", async () => {
    const { service, deps } = buildService();

    await service.createSecretApprovalSideEffects({ ...SIDE_EFFECTS_DTO, tx: CALLER_TX });

    expect(deps.approvalRequestDAL.findById).toHaveBeenCalledWith("request-1", CALLER_TX);
    expect(deps.secretChangeRequestDAL.findOne).toHaveBeenCalledWith({ approvalRequestId: "request-1" }, CALLER_TX);
    expect(deps.secretChangePolicyService.findSecretChangePolicyById).toHaveBeenCalledWith("policy-1", CALLER_TX);
    expect(deps.projectDAL.findById).toHaveBeenCalledWith("project-1", CALLER_TX);
    expect(runSecretChangeRequestSideEffects).toHaveBeenCalledWith({
      approvalRequest: APPROVAL_REQUEST,
      secretChangeRequest: SECRET_CHANGE_REQUEST,
      policy: POLICY,
      project: PROJECT,
      commits: [{ id: "commit-1" }],
      environment: "dev",
      secretPath: "/app",
      secretKeys: ["NEW_KEY"],
      actor: ActorType.USER,
      actorId: "user-1",
      actorOrgId: "org-1",
      tx: CALLER_TX
    });
  });

  test("reads an unknown request as not found and refuses one whose policy is gone", async () => {
    const { service, deps } = buildService();

    deps.approvalRequestDAL.findById.mockResolvedValueOnce(null);
    await expect(service.createSecretApprovalSideEffects(SIDE_EFFECTS_DTO)).rejects.toBeInstanceOf(NotFoundError);

    deps.secretChangePolicyService.findSecretChangePolicyById.mockResolvedValueOnce(null);
    await expect(service.createSecretApprovalSideEffects(SIDE_EFFECTS_DTO)).rejects.toThrow("has been deleted");
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
  });
});

describe("secretChangeRequest change requests for a secret import's pinned versions", () => {
  const UPDATE_LINE = {
    op: ImportPinLineOp.Update,
    fromSecretVersionId: "version-a-2",
    toSecretVersionId: "version-a-3"
  };
  const STORED_UPDATE_LINE = {
    id: "line-1",
    secretChangeId: "change-open",
    ...UPDATE_LINE,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    secretId: "secret-a",
    secretKey: "API_KEY",
    toVersion: {
      id: "version-a-3",
      version: 3,
      key: "API_KEY",
      encryptedValue: Buffer.from("new"),
      encryptedComment: null,
      skipMultilineEncoding: null,
      folderId: "folder-shared"
    },
    fromVersion: {
      id: "version-a-2",
      version: 2,
      key: "API_KEY",
      encryptedValue: Buffer.from("old"),
      encryptedComment: null,
      skipMultilineEncoding: null,
      folderId: "folder-shared"
    }
  };
  const OPEN_REQUEST = { secretChangeId: "change-open", approvalRequestId: "request-open" };
  const PIN_CHANGE_REQUEST = { ...SECRET_CHANGE_REQUEST, secretImportId: "import-1" };

  beforeEach(() => {
    resolveRequester.mockReset().mockResolvedValue(REQUESTER);
    runSecretChangeRequestSideEffects.mockClear();
    queueChangeRequestWebhook.mockClear();
    syncMergedSecrets.mockClear();
    detectSecretApprovalCommitConflicts
      .mockReset()
      .mockResolvedValue({ conflicts: [], creates: [], updates: [], deletes: [] });
    applySecretApprovalCommitsV2Bridge.mockReset();
    findMergedFolder.mockReset().mockResolvedValue(MERGED_FOLDER);
  });

  const sync = (
    service: ReturnType<typeof buildService>["service"],
    lines: (typeof UPDATE_LINE)[] = [UPDATE_LINE],
    tx: Knex = CALLER_TX
  ) =>
    service.syncImportPinChangeRequest(
      {
        policyId: "policy-1",
        projectId: "project-1",
        folderId: "folder-1",
        environment: "dev",
        secretPath: "/app",
        secretImportId: "import-1",
        actor: ActorType.USER,
        actorId: "user-1",
        actorOrgId: "org-1",
        lines
      },
      tx
    );

  test("opens a request that carries the import and its lines, with no secret commits, and tells the approvers", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findImportVersionsBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);

    const result = await sync(service);

    expect(result).toEqual({ outcome: ImportPinChangeRequestOutcome.Opened, approvalRequestId: "request-1" });
    expect(deps.approvalPolicyDAL.findByIdForShare).toHaveBeenCalledWith("policy-1", CALLER_TX);
    expect(deps.secretChangeRequestDAL.findOpenBySecretImportId).toHaveBeenCalledWith("import-1", CALLER_TX);
    expect(deps.secretChangeRequestDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ folderId: "folder-1", secretImportId: "import-1", hasMerged: false }),
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.insertImportVersions).toHaveBeenCalledWith(
      [{ ...UPDATE_LINE, secretChangeId: "change-1" }],
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.insertV2Bridge).toHaveBeenCalledWith([], CALLER_TX);
    expect(runSecretChangeRequestSideEffects).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: "dev",
        secretPath: "/app",
        secretKeys: ["API_KEY"],
        actor: ActorType.USER,
        actorId: "user-1",
        actorOrgId: "org-1"
      })
    );
    expect(runSecretChangeRequestSideEffects.mock.calls[0][0]).not.toHaveProperty("tx");
    expect(deps.auditLogService.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        orgId: "org-1",
        event: {
          type: EventType.SECRET_APPROVAL_REQUEST,
          metadata: expect.objectContaining({
            secretApprovalRequestId: "request-1",
            eventType: SecretApprovalEvent.ImportUpdate,
            secretImportId: "import-1",
            importFromEnvironment: "prod",
            importFromSecretPath: "/shared",
            secrets: [{ secretKey: "API_KEY" }],
            environment: "dev",
            secretPath: "/app"
          }) as unknown
        }
      })
    );
  });

  test("announces the request only once the caller's transaction commits, and never when it rolls back", async () => {
    const { service } = buildService();
    let commit: () => void = () => undefined;
    const committedTx = {
      executionPromise: new Promise<void>((resolve) => {
        commit = resolve;
      })
    } as unknown as Knex;
    const rollback = Promise.reject(new Error("rolled back"));
    rollback.catch(() => undefined);
    const rolledBackTx = { executionPromise: rollback } as unknown as Knex;

    await sync(service, [UPDATE_LINE], committedTx);
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
    commit();
    await vi.waitFor(() => expect(runSecretChangeRequestSideEffects).toHaveBeenCalledTimes(1));

    runSecretChangeRequestSideEffects.mockClear();
    await sync(service, [UPDATE_LINE], rolledBackTx);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
  });

  test("leaves the open request alone when it already carries the same lines", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);
    deps.secretChangeRequestDAL.findImportVersionsBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);
    deps.secretChangeRequestDAL.findImportVersionSummariesBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);

    const result = await sync(service);

    expect(result).toEqual({ outcome: ImportPinChangeRequestOutcome.Unchanged, approvalRequestId: "request-open" });
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.create).not.toHaveBeenCalled();
    expect(runSecretChangeRequestSideEffects).not.toHaveBeenCalled();
  });

  test("closes the open request and opens a new one when the source changed again", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);
    deps.secretChangeRequestDAL.findImportVersionsBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);
    deps.secretChangeRequestDAL.findImportVersionSummariesBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);
    const newerLine = { ...UPDATE_LINE, toSecretVersionId: "version-a-4" };

    const result = await sync(service, [newerLine]);

    expect(result).toMatchObject({ outcome: ImportPinChangeRequestOutcome.Opened });
    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-open",
      { status: ApprovalRequestStatus.Closed },
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-open",
      { statusChangedByUserId: "user-1" },
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.insertImportVersions).toHaveBeenCalledWith(
      [{ ...newerLine, secretChangeId: "change-1" }],
      CALLER_TX
    );
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        action: ChangeRequestWebhookAction.Closed,
        approvalRequest: expect.objectContaining({
          id: "request-open",
          status: ApprovalRequestStatus.Closed
        }) as unknown,
        environment: "dev",
        environmentName: "Development",
        secretPath: "/app"
      })
    );
  });

  test("closes the open request and opens nothing when the import matches its source again", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);

    const result = await sync(service, []);

    expect(result).toEqual({ outcome: ImportPinChangeRequestOutcome.Closed });
    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-open",
      { status: ApprovalRequestStatus.Closed },
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.create).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).toHaveBeenCalledTimes(1);
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ action: ChangeRequestWebhookAction.Closed })
    );
  });

  test("sends the Closed webhook of a request it closes only once the caller's transaction commits", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);
    let commit: () => void = () => undefined;
    const committedTx = {
      executionPromise: new Promise<void>((resolve) => {
        commit = resolve;
      })
    } as unknown as Knex;

    await sync(service, [], committedTx);
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
    commit();
    await vi.waitFor(() => expect(queueChangeRequestWebhook).toHaveBeenCalledTimes(1));
  });

  test("does nothing when there is no difference and no open request", async () => {
    const { service, deps } = buildService();

    const result = await sync(service, []);

    expect(result).toEqual({ outcome: ImportPinChangeRequestOutcome.Unchanged });
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("refuses with a readable reason, instead of throwing, when the policy has no approvers", async () => {
    const { service, deps } = buildService({ steps: [] });
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);

    const result = await sync(service);

    expect(result).toEqual({
      outcome: ImportPinChangeRequestOutcome.Refused,
      reason:
        "The source has newer secret versions, but secret change policy 'dev-policy' has no approvers to review them. Edit the policy and set its approvers."
    });
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.create).not.toHaveBeenCalled();
  });

  test("refuses when the policy was deleted while the request was being opened", async () => {
    const { service, deps } = buildService();
    deps.approvalPolicyDAL.findByIdForShare.mockResolvedValue(undefined);

    const result = await sync(service);

    expect(result).toMatchObject({ outcome: ImportPinChangeRequestOutcome.Refused });
    expect(deps.secretChangeRequestDAL.findOpenBySecretImportId).not.toHaveBeenCalled();
  });

  test("closes the open requests of an import that is deleted or repointed", async () => {
    const { service, deps } = buildService();
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);

    await service.closeImportPinChangeRequests({ secretImportId: "import-1", closedByUserId: "user-9" }, CALLER_TX);

    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-open",
      { status: ApprovalRequestStatus.Closed },
      CALLER_TX
    );
    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-open",
      { statusChangedByUserId: "user-9" },
      CALLER_TX
    );
    expect(queueChangeRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ action: ChangeRequestWebhookAction.Closed })
    );
  });

  const approvedStep = {
    ...REQUEST_STEP,
    approvals: [
      {
        id: "approval-1",
        stepId: "step-1",
        approverUserId: "approver-1",
        decision: ApprovalRequestApprovalDecision.Approved
      }
    ]
  };
  const merge = (service: ReturnType<typeof buildService>["service"]) =>
    service.mergeSecretApprovalRequest(
      asActorContext({
        approvalId: "request-1",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1"
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["mergeSecretApprovalRequest"]>[0]
    );
  const buildPinMergeService = () => {
    const built = buildService({ requestSteps: [approvedStep] });
    built.deps.secretChangeRequestDAL.findOne.mockResolvedValue(PIN_CHANGE_REQUEST);
    built.deps.secretChangeRequestDAL.findBySecretChangeIdBridgeSecretV2.mockResolvedValue([]);
    built.deps.secretChangeRequestDAL.findImportVersionsBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);
    return built;
  };

  test("merging pins the approved versions under the folder lock, taken before the request lock, and syncs the folder", async () => {
    const { service, deps } = buildPinMergeService();
    deps.secretImportVersionDAL.findPinsByImportId.mockResolvedValue([
      { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }
    ]);

    const result = await merge(service);

    expect(deps.folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-1"], OWN_TX);
    expect(deps.folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      deps.approvalRequestDAL.findByIdForUpdate.mock.invocationCallOrder[0]
    );
    expect(deps.folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
    expect(deps.secretImportDAL.findOne).toHaveBeenCalledWith({ id: "import-1", folderId: "folder-1" }, OWN_TX);
    expect(deps.secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith(
      [{ secretImportId: "import-1", secretVersionId: "version-a-3", secretId: "secret-a" }],
      OWN_TX
    );
    expect(applySecretApprovalCommitsV2Bridge).not.toHaveBeenCalled();
    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-1",
      { conflicts: "[]", hasMerged: true, statusChangedByUserId: "approver-1", bypassReason: null },
      OWN_TX
    );
    expect(syncMergedSecrets).not.toHaveBeenCalled();
    expect(deps.secretQueueService.syncSecrets).toHaveBeenCalledWith({
      projectId: "project-1",
      orgId: "org-1",
      secretPath: "/app",
      environmentSlug: "dev",
      environmentName: "Development",
      actorId: "approver-1",
      actor: ActorType.USER,
      events: [
        { type: ProjectEvents.SecretImportMutation, projectId: "project-1", secretPath: "/app", environment: "dev" }
      ]
    });
    expect(deps.secretImportDAL.updateById).toHaveBeenCalledWith(
      "import-1",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true },
      OWN_TX
    );
    expect(deps.secretImportDAL.updateById).toHaveBeenCalledTimes(1);
    expect(result.mergedImport).toEqual({
      secretImportId: "import-1",
      environment: "dev",
      secretPath: "/app",
      secretKeys: ["API_KEY"],
      importFromEnvironment: "prod",
      importFromSecretPath: "/shared"
    });
    expect(result.secretMutationEvents).toEqual([]);
  });

  test("merging records a line as a conflict when the pin has already moved past the approved version", async () => {
    const { service, deps } = buildPinMergeService();
    deps.secretImportVersionDAL.findPinsByImportId.mockResolvedValue([
      { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-5", version: 5 }
    ]);

    await merge(service);

    expect(deps.secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith([], OWN_TX);
    expect(deps.secretChangeRequestDAL.updateById).toHaveBeenCalledWith(
      "change-1",
      expect.objectContaining({ conflicts: JSON.stringify([{ secretId: "line-1", op: SecretOperations.Update }]) }),
      OWN_TX
    );
  });

  test("merging is refused, with nothing written, when the import is gone from the folder", async () => {
    const { service, deps } = buildPinMergeService();
    deps.secretImportDAL.findOne.mockResolvedValue(undefined);

    await expect(merge(service)).rejects.toThrow(
      "This change request updates a secret import that no longer exists in this folder. Close the request instead."
    );
    expect(deps.secretImportVersionDAL.upsertNewerPins).not.toHaveBeenCalled();
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
  });

  const setImportRequestStatus = (
    service: ReturnType<typeof buildService>["service"],
    status: RequestState.Open | RequestState.Closed
  ) =>
    service.updateApprovalStatus(
      asActorContext({
        approvalId: "request-1",
        actor: ActorType.USER,
        actorId: "approver-1",
        actorOrgId: "org-1",
        status
      }) as unknown as Parameters<ReturnType<typeof buildService>["service"]["updateApprovalStatus"]>[0]
    );
  const buildReopenService = () => {
    const built = buildService();
    const closedRequest = { ...APPROVAL_REQUEST, status: ApprovalRequestStatus.Closed };
    built.deps.approvalRequestDAL.findById.mockResolvedValue(closedRequest);
    built.deps.approvalRequestDAL.findByIdForUpdate.mockResolvedValue(closedRequest);
    built.deps.secretChangeRequestDAL.findOne.mockResolvedValue(PIN_CHANGE_REQUEST);
    return built;
  };
  const buildCloseService = () => {
    const built = buildService();
    built.deps.secretChangeRequestDAL.findOne.mockResolvedValue(PIN_CHANGE_REQUEST);
    return built;
  };

  test("reopening a request that updates a secret import is refused, with nothing written", async () => {
    const { service, deps } = buildReopenService();

    await expect(setImportRequestStatus(service, RequestState.Open)).rejects.toMatchObject({
      name: "ReopenImportChangeRequest"
    });
    expect(deps.approvalRequestDAL.updateById).not.toHaveBeenCalled();
    expect(deps.secretImportDAL.update).not.toHaveBeenCalled();
    expect(queueChangeRequestWebhook).not.toHaveBeenCalled();
  });

  test("closing the import's request, under the folder lock taken first, tells the import it was closed", async () => {
    const { service, deps } = buildCloseService();

    await setImportRequestStatus(service, RequestState.Closed);

    expect(deps.folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-1"], OWN_TX);
    expect(deps.folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      deps.approvalRequestDAL.findByIdForUpdate.mock.invocationCallOrder[0]
    );
    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalledWith(
      "request-1",
      { status: ApprovalRequestStatus.Closed },
      OWN_TX
    );
    expect(deps.secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-1", replicationStatus: PINS_AWAITING_APPROVAL_STATUS },
      {
        lastReplicated: expect.any(Date) as Date,
        replicationStatus: PINS_CHANGE_REQUEST_CLOSED_STATUS,
        isReplicationSuccess: false
      },
      OWN_TX
    );
  });

  test("closing the import's request leaves its status alone while another request is still open", async () => {
    const { service, deps } = buildCloseService();
    deps.secretChangeRequestDAL.findOpenBySecretImportId.mockResolvedValue([OPEN_REQUEST]);

    await setImportRequestStatus(service, RequestState.Closed);

    expect(deps.approvalRequestDAL.updateById).toHaveBeenCalled();
    expect(deps.secretImportDAL.update).not.toHaveBeenCalled();
  });

  const details = (service: ReturnType<typeof buildService>["service"], actorId = "approver-1") =>
    service.getSecretApprovalDetails(
      asActorContext({ id: "request-1", actor: ActorType.USER, actorId, actorOrgId: "org-1" }) as unknown as Parameters<
        ReturnType<typeof buildService>["service"]["getSecretApprovalDetails"]
      >[0]
    );
  type TFolderLocation = { id: string; environmentSlug: string; environmentName: string; path: string };
  const FOLDERS_BY_ID: Record<string, TFolderLocation | undefined> = {
    "folder-1": { id: "folder-1", environmentSlug: "dev", environmentName: "Development", path: "/app" },
    "folder-shared": { id: "folder-shared", environmentSlug: "prod", environmentName: "Production", path: "/shared" }
  };
  const buildPinDetailsService = () => {
    const built = buildService();
    built.deps.secretChangeRequestDAL.findOne.mockResolvedValue(PIN_CHANGE_REQUEST);
    built.deps.secretChangeRequestDAL.findBySecretChangeIdBridgeSecretV2.mockResolvedValue([]);
    built.deps.secretChangeRequestDAL.findImportVersionsBySecretChangeIds.mockResolvedValue([STORED_UPDATE_LINE]);
    built.deps.secretImportVersionDAL.findTagsBySecretIds.mockResolvedValue({
      tagsBySecretId: new Map([["secret-a", [{ id: "tag-billing", slug: "billing", name: "billing", color: null }]]]),
      lastRecordedTagsBySecretId: new Map()
    });
    built.deps.folderDAL.findSecretPathByFolderIds.mockImplementation((_projectId: string, folderIds: string[]) =>
      Promise.resolve(folderIds.map((folderId) => FOLDERS_BY_ID[folderId]))
    );
    return built;
  };
  const asReaderOf = (built: ReturnType<typeof buildService>, readablePath: string) => {
    const can = vi.fn(({ fields }: { fields?: { secretPath?: string } }) => fields?.secretPath === readablePath);
    const readerPermission: Record<string, unknown> = { can, hasRole: built.hasRole };
    readerPermission.toAbility = () => readerPermission;
    built.hasRole.mockReturnValue(true);
    built.deps.secretsPermissionService.getSecretsPermission.mockResolvedValue({
      permission: readerPermission,
      folderGrants: FolderGrants.none()
    });
    return can;
  };

  test("the request's details list each line as a commit, with the approved and the currently pinned version", async () => {
    const { service } = buildPinDetailsService();

    const result = await details(service);

    expect(result.secretImportId).toBe("import-1");
    expect(result.commits).toEqual([
      {
        id: "line-1",
        op: SecretOperations.Update,
        secretKey: "API_KEY",
        secretValueHidden: false,
        secretValue: "plain:new",
        secretComment: "",
        skipMultilineEncoding: undefined,
        isRotatedSecret: false,
        tags: [],
        secretMetadata: [],
        createdAt: STORED_UPDATE_LINE.createdAt,
        updatedAt: STORED_UPDATE_LINE.updatedAt,
        secret: {
          id: "secret-a",
          version: 2,
          secretKey: "API_KEY",
          secretValueHidden: false,
          secretValue: "plain:old",
          secretComment: ""
        },
        secretVersion: {
          id: "version-a-2",
          version: 2,
          secretKey: "API_KEY",
          secretValueHidden: false,
          secretValue: "plain:old",
          secretComment: "",
          tags: [],
          secretMetadata: [],
          skipMultilineEncoding: null
        }
      }
    ]);
  });

  test("the values are hidden from a caller who is not a reviewer and cannot read the source's secrets", async () => {
    const { service, hasRole } = buildPinDetailsService();
    hasRole.mockReturnValue(true);

    const result = await details(service, "admin-1");

    expect(result.commits).toEqual([
      expect.objectContaining({
        secretValueHidden: true,
        secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK,
        secretVersion: expect.objectContaining({ secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK }) as unknown
      })
    ]);
  });

  test("the values are checked against the folder their versions live in, with the source secret's tags", async () => {
    const built = buildPinDetailsService();
    const can = asReaderOf(built, "/shared");

    const result = await details(built.service, "reader-1");

    expect(result.commits).toEqual([expect.objectContaining({ secretValueHidden: false, secretValue: "plain:new" })]);
    expect(can).toHaveBeenCalledWith(
      expect.objectContaining({ fields: { environment: "prod", secretPath: "/shared", secretTags: ["billing"] } })
    );
  });

  test("the values of an older request stay hidden from a reader of the source the import was repointed to", async () => {
    const built = buildPinDetailsService();
    built.deps.secretImportDAL.findOne.mockResolvedValue({ ...PINNED_IMPORT, importPath: "/public" });
    built.deps.approvalRequestDAL.findById.mockResolvedValue({
      ...APPROVAL_REQUEST,
      status: ApprovalRequestStatus.Closed
    });
    asReaderOf(built, "/public");

    const result = await details(built.service, "reader-1");

    expect(result.commits).toEqual([
      expect.objectContaining({
        secretValueHidden: true,
        secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK,
        secretVersion: expect.objectContaining({ secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK }) as unknown
      })
    ]);
  });

  test("the values of versions whose folder is gone are shown only to a reviewer of the open request", async () => {
    const built = buildPinDetailsService();
    built.deps.folderDAL.findSecretPathByFolderIds.mockImplementation((_projectId: string, folderIds: string[]) =>
      Promise.resolve(folderIds.map((folderId) => (folderId === "folder-shared" ? undefined : FOLDERS_BY_ID[folderId])))
    );

    expect((await details(built.service)).commits).toEqual([
      expect.objectContaining({ secretValueHidden: false, secretValue: "plain:new" })
    ]);

    const can = vi.fn().mockReturnValue(true);
    const readerPermission: Record<string, unknown> = { can, hasRole: built.hasRole };
    readerPermission.toAbility = () => readerPermission;
    built.deps.secretsPermissionService.getSecretsPermission.mockResolvedValue({
      permission: readerPermission,
      folderGrants: FolderGrants.none()
    });

    expect((await details(built.service, "reader-1")).commits).toEqual([
      expect.objectContaining({ secretValueHidden: true, secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK })
    ]);
  });
});
