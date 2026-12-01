import { Knex } from "knex";

import { ProjectMembershipRole, SecretType, TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { ApproverType } from "@app/ee/services/access-approval-policy/access-approval-policy-types";
import {
  RequestState,
  SECRET_CHANGE_REQUEST_AUTO_APPROVAL_MAX_ATTEMPTS
} from "@app/ee/services/secret-change-request/secret-change-request-types";
import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";

import { createFolder, deleteFolder } from "e2e-test/testUtils/folders";
import { addIdentityToProject, createIdentityActor } from "e2e-test/testUtils/identities";
import { pollUntil } from "e2e-test/testUtils/poll";
import { createSecretChangePolicy, updateSecretChangePolicy } from "e2e-test/testUtils/secret-approval-policies";

type TAutoApprovalOutcome = {
  approvedAt: string | null;
  approvedByRuleId: string | null;
  rules: { id: string; name: string; passed: boolean }[];
};
type TRequestDetails = {
  id: string;
  status: string;
  hasMerged: boolean;
  autoApproval?: TAutoApprovalOutcome;
  autoApprovedAt: string | null;
  autoApprovalInputs: unknown[];
  autoApprovalAttemptsRemaining: number;
};

const getDb = () => (globalThis as unknown as { testDb: Knex }).testDb;

const projectId = seedData1.projectV3.id;
const envSlug = seedData1.environment.slug;
const authHeaders = () => ({ authorization: `Bearer ${jwtAuthToken}` });
const approvers = [{ type: ApproverType.User, id: seedData1.id }];
const REQUESTER_RULE = {
  inputs: [],
  rules: [
    {
      name: "Requester is the project admin",
      conditions: [{ subject: "requester", constraint: "is-one-of", values: [`user:${seedData1.id}`] }]
    }
  ]
};

const createSecret = (secretPath: string, key: string, authToken = jwtAuthToken) =>
  testServer.inject({
    method: "POST",
    url: `/api/v4/secrets/${key}`,
    headers: { authorization: `Bearer ${authToken}` },
    body: {
      projectId,
      environment: envSlug,
      secretPath,
      type: SecretType.Shared,
      secretKey: key,
      secretValue: "value"
    }
  });

const getSecret = (secretPath: string, key: string) =>
  testServer.inject({
    method: "GET",
    url: `/api/v4/secrets/${key}?projectId=${projectId}&environment=${envSlug}&secretPath=${encodeURIComponent(secretPath)}`,
    headers: authHeaders()
  });

const getRequest = async (id: string) => {
  const res = await testServer.inject({
    method: "GET",
    url: `/api/v1/secret-approval-requests/${id}`,
    headers: authHeaders()
  });
  expect(res.statusCode, res.payload).toBe(200);
  return res.json<{ approval: TRequestDetails }>().approval;
};

const submitAutoApproval = (id: string, body: Record<string, unknown> = {}) =>
  testServer.inject({
    method: "POST",
    url: `/api/v1/secret-approval-requests/${id}/auto-approval`,
    headers: authHeaders(),
    body
  });

const mergeRequest = (id: string) =>
  testServer.inject({
    method: "POST",
    url: `/api/v1/secret-approval-requests/${id}/merge`,
    headers: authHeaders(),
    body: {}
  });

const waitForAutoApproval = (id: string) =>
  pollUntil({
    describe: `secret change request ${id} to be auto-approved`,
    read: () => getRequest(id),
    done: (request) => Boolean(request.autoApprovedAt)
  });

const OUTBOX_DELIVERY_TIMEOUT_MS = 30_000;

describe("Secret change request auto-approval", () => {
  const ASYNC_FOLDER = "sar-auto-approval-async";
  const SUBMIT_FOLDER = "sar-auto-approval-submit";
  const EXHAUSTED_FOLDER = "sar-auto-approval-exhausted";
  const IDENTITY_FOLDER = "sar-auto-approval-identity";
  const folderIds: string[] = [];
  const policyIds: string[] = [];
  const requestIds: string[] = [];
  let submitPolicyId: string;

  const openRequest = async (secretPath: string, key: string) => {
    const res = await createSecret(secretPath, key);
    expect(res.statusCode, res.payload).toBe(200);
    const { approval } = res.json<{ approval: { id: string; status: string } }>();
    expect(approval.status).toBe(RequestState.Open);
    requestIds.push(approval.id);
    return approval.id;
  };

  beforeAll(async () => {
    for await (const name of [ASYNC_FOLDER, SUBMIT_FOLDER, EXHAUSTED_FOLDER, IDENTITY_FOLDER]) {
      const folder = await createFolder({
        workspaceId: projectId,
        environmentSlug: envSlug,
        secretPath: "/",
        name,
        authToken: jwtAuthToken
      });
      folderIds.push(folder.id);
    }

    const asyncPolicy = await createSecretChangePolicy({
      body: {
        projectId,
        environment: envSlug,
        secretPath: `/${ASYNC_FOLDER}`,
        approvers,
        approvals: 1,
        name: "auto-approval-async-policy",
        autoApproval: REQUESTER_RULE
      },
      authToken: jwtAuthToken
    });
    const submitPolicy = await createSecretChangePolicy({
      body: {
        projectId,
        environment: envSlug,
        secretPath: `/${SUBMIT_FOLDER}`,
        approvers,
        approvals: 1,
        name: "auto-approval-submit-policy"
      },
      authToken: jwtAuthToken
    });
    const exhaustedPolicy = await createSecretChangePolicy({
      body: {
        projectId,
        environment: envSlug,
        secretPath: `/${EXHAUSTED_FOLDER}`,
        approvers,
        approvals: 1,
        name: "auto-approval-exhausted-policy"
      },
      authToken: jwtAuthToken
    });
    submitPolicyId = submitPolicy.id;
    policyIds.push(asyncPolicy.id, submitPolicy.id, exhaustedPolicy.id);
  });

  afterAll(async () => {
    const db = getDb();
    await db(TableName.ApprovalRequests).whereIn("id", requestIds).del();
    await db(TableName.ApprovalPolicies).whereIn("id", policyIds).del();
    for await (const id of folderIds) {
      await deleteFolder({
        workspaceId: projectId,
        environmentSlug: envSlug,
        secretPath: "/",
        id,
        authToken: jwtAuthToken,
        forceDelete: true
      });
    }
  });

  test(
    "a rule that needs no request form field approves the request after the secret write returns",
    async () => {
      const requestId = await openRequest(`/${ASYNC_FOLDER}`, "AUTO_ASYNC_MERGED");

      const request = await waitForAutoApproval(requestId);

      expect(request).toMatchObject({ status: RequestState.Open, hasMerged: false });
      expect(request).not.toHaveProperty("autoApprovalEvidence");
      expect(request.autoApproval?.rules).toMatchObject([{ name: "Requester is the project admin", passed: true }]);

      const row = await getDb()(TableName.ApprovalRequests).where({ id: requestId }).first();
      expect(row?.status).toBe(ApprovalRequestStatus.Open);
      expect(row?.autoApprovedAt).toBeInstanceOf(Date);
      expect(row?.autoApprovalEvidence).toMatchObject({
        rules: [{ name: "Requester is the project admin", passed: true }]
      });
      const steps = await getDb()(TableName.ApprovalRequestSteps).where({ requestId });
      expect(
        await getDb()(TableName.ApprovalRequestApprovals).whereIn(
          "stepId",
          steps.map((step) => step.id)
        )
      ).toHaveLength(0);

      const mergeRes = await mergeRequest(requestId);
      expect(mergeRes.statusCode, mergeRes.payload).toBe(200);
      expect((await getSecret(`/${ASYNC_FOLDER}`, "AUTO_ASYNC_MERGED")).statusCode).toBe(200);
      expect(await getDb()(TableName.ApprovalRequests).where({ id: requestId }).first()).toMatchObject({
        status: ApprovalRequestStatus.Closed
      });
    },
    OUTBOX_DELIVERY_TIMEOUT_MS
  );

  test(
    "a request that is already auto-approved cannot be submitted again",
    async () => {
      const requestId = await openRequest(`/${ASYNC_FOLDER}`, "AUTO_ASYNC_RESUBMIT");
      await waitForAutoApproval(requestId);

      const res = await submitAutoApproval(requestId);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ message: string }>().message).toContain("already auto-approved");
    },
    OUTBOX_DELIVERY_TIMEOUT_MS
  );

  test("only whoever opened the request can submit it, and a policy without rules approves nothing", async () => {
    const db = getDb();
    const requestId = await openRequest(`/${SUBMIT_FOLDER}`, "AUTO_SUBMIT");

    await db(TableName.ApprovalRequests)
      .where({ id: requestId })
      .update({ requesterId: null, machineIdentityId: seedData1.machineIdentity.id });
    expect((await submitAutoApproval(requestId)).statusCode).toBe(403);
    await db(TableName.ApprovalRequests)
      .where({ id: requestId })
      .update({ requesterId: seedData1.id, machineIdentityId: null });

    const res = await submitAutoApproval(requestId);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ message: string }>().message).toContain("has no auto-approval rules");

    const unreviewedMerge = await mergeRequest(requestId);
    expect(unreviewedMerge.statusCode).toBe(400);
    expect(await getRequest(requestId)).toMatchObject({
      autoApprovalInputs: [],
      autoApprovalAttemptsRemaining: SECRET_CHANGE_REQUEST_AUTO_APPROVAL_MAX_ATTEMPTS
    });
    expect((await getRequest(requestId)).autoApproval).toBeUndefined();
    expect(await db(TableName.SecretChangeRequests).where({ approvalRequestId: requestId }).first()).toMatchObject({
      autoApprovalAttempts: 0
    });
  });

  test("the opener submits a request, a rule approves it and it stays open until someone merges it", async () => {
    const requestId = requestIds[requestIds.length - 1];
    await updateSecretChangePolicy({
      policyId: submitPolicyId,
      body: { approvers, approvals: 1, autoApproval: REQUESTER_RULE },
      authToken: jwtAuthToken
    });

    const res = await submitAutoApproval(requestId, { autoApprovalInputs: [] });

    expect(res.statusCode, res.payload).toBe(200);
    const body = res.json<{
      approval: TRequestDetails;
      autoApprovedAt: string | null;
      autoApprovalAttemptsRemaining: number;
    }>();
    expect(body.approval).toMatchObject({ id: requestId, status: RequestState.Open, hasMerged: false });
    expect(body.autoApprovalAttemptsRemaining).toBe(SECRET_CHANGE_REQUEST_AUTO_APPROVAL_MAX_ATTEMPTS - 1);
    expect(body.autoApprovedAt).toEqual(expect.any(String));
    expect(body).not.toHaveProperty("autoApproval");

    const mergeRes = await mergeRequest(requestId);
    expect(mergeRes.statusCode, mergeRes.payload).toBe(200);
    expect((await getSecret(`/${SUBMIT_FOLDER}`, "AUTO_SUBMIT")).statusCode).toBe(200);
  });

  test("a request whose opener used every attempt cannot be submitted again", async () => {
    const requestId = await openRequest(`/${EXHAUSTED_FOLDER}`, "AUTO_SUBMIT_EXHAUSTED");
    await getDb()(TableName.SecretChangeRequests)
      .where({ approvalRequestId: requestId })
      .update({ autoApprovalAttempts: SECRET_CHANGE_REQUEST_AUTO_APPROVAL_MAX_ATTEMPTS });

    const res = await submitAutoApproval(requestId, { autoApprovalInputs: [] });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ message: string }>().message).toContain(
      `has used all ${SECRET_CHANGE_REQUEST_AUTO_APPROVAL_MAX_ATTEMPTS} of its auto-approval attempts`
    );
    expect((await getRequest(requestId)).autoApprovalAttemptsRemaining).toBe(0);
  });

  test(
    "a rule names a machine identity of the project and approves the request that identity opens",
    async () => {
      const identity = await createIdentityActor({ orgId: seedData1.organization.id, authToken: jwtAuthToken });
      const policyBody = {
        projectId,
        environment: envSlug,
        secretPath: `/${IDENTITY_FOLDER}`,
        approvers,
        approvals: 1,
        name: "auto-approval-identity-policy",
        bypassForMachineIdentities: false,
        autoApproval: {
          inputs: [],
          rules: [
            {
              name: "Requester is the deploy identity",
              conditions: [
                { subject: "requester", constraint: "is-one-of", values: [`identity:${identity.identityId}`] }
              ]
            }
          ]
        }
      };

      const outsideProject = await testServer.inject({
        method: "POST",
        url: "/api/v2/secret-approvals",
        headers: authHeaders(),
        body: policyBody
      });
      expect(outsideProject.statusCode).toBe(400);
      expect(outsideProject.json<{ message: string }>().message).toContain(
        `checks for machine identity '${identity.identityId}', which isn't a member of the policy's project`
      );

      await addIdentityToProject({
        projectId,
        identityId: identity.identityId,
        role: ProjectMembershipRole.Admin,
        authToken: jwtAuthToken
      });
      const policy = await createSecretChangePolicy({ body: policyBody, authToken: jwtAuthToken });
      policyIds.push(policy.id);

      const res = await createSecret(`/${IDENTITY_FOLDER}`, "AUTO_IDENTITY", identity.authToken);
      expect(res.statusCode, res.payload).toBe(200);
      const { approval } = res.json<{ approval: { id: string; status: string } }>();
      requestIds.push(approval.id);
      expect(approval.status).toBe(RequestState.Open);

      const request = await waitForAutoApproval(approval.id);

      expect(request.autoApproval?.rules).toMatchObject([{ name: "Requester is the deploy identity", passed: true }]);
      expect(await getDb()(TableName.ApprovalRequests).where({ id: approval.id }).first()).toMatchObject({
        requesterId: null,
        machineIdentityId: identity.identityId
      });
    },
    OUTBOX_DELIVERY_TIMEOUT_MS
  );
});
