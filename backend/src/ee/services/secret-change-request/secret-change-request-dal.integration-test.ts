import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction, TTransaction } from "@app/domains/lib/transactions";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalsModule,
  ApproverType,
  TApprovalsDeps
} from "@app/domains/platform/approvals/ce/module";

import { secretChangeRequestDALFactory } from "./secret-change-request-dal";
import { RequestState } from "./secret-change-request-types";

// Secret change requests are opened, reviewed and closed through the Approvals module, while the list, the counts
// and the membership checks read those rows through this DAL.
describe("secretChangeRequestDAL on Postgres, reading requests the Approvals module opened", () => {
  const h = setupIntegration();

  const setup = async () => {
    const tenant = await h.newTenant();
    const [requester, approver, groupMember, stranger] = await Promise.all([
      h.factories.user(),
      h.factories.user(),
      h.factories.user(),
      h.factories.user()
    ]);
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: tenant.org.id, name: "Reviewers", slug: `reviewers-${tenant.org.id}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ userId: groupMember.id, groupId: group.id });
    const dev = tenant.environments.find((environment) => environment.slug === "dev")!;
    const [folder] = await h.db(TableName.SecretFolder).insert({ name: "root", envId: dev.id }).returning("*");

    // Opening, reviewing and closing reach none of the module's other dependencies.
    const approvals = new ApprovalsModule({ db: h.db } as TApprovalsDeps);
    const inTx = <T>(work: (tx: TTransaction) => Promise<T>) => h.db.transaction((tx) => work(sealKnexTransaction(tx)));
    const dal = secretChangeRequestDALFactory(h.db);

    const policy = await inTx(async (tx) => {
      const policies = approvals.approvalPolicyService.within(tx);
      const created = await policies.createScopePolicy({
        projectId: tenant.project.id,
        organizationId: tenant.org.id,
        type: ApprovalPolicyType.SecretChange,
        name: "dev-policy",
        conditions: [],
        constraints: { allowedSelfApprovals: true },
        steps: [
          {
            name: null,
            requiredApprovals: 1,
            notifyApprovers: false,
            approvers: [
              { type: ApproverType.User, id: approver.id },
              { type: ApproverType.Group, id: group.id }
            ]
          }
        ],
        scopeType: null,
        scopeId: null
      });
      await policies.addSecretEnvironments(created.id, [{ envId: dev.id, secretPath: "/" }]);
      return created;
    });
    const opened = await inTx((tx) =>
      approvals.approvalRevisableReviewService.within(tx).openRequest({
        projectId: tenant.project.id,
        organizationId: tenant.org.id,
        policy: { id: policy.id, type: policy.type, scopeType: null, scopeId: null, steps: policy.steps },
        requesterUserId: requester.id,
        requesterName: "Rae",
        requesterEmail: requester.email ?? "",
        requestData: {}
      })
    );
    const slug = `change-${opened.id}`;
    await dal.create({ approvalRequestId: opened.id, folderId: folder.id, slug });

    const reviews = <T>(
      work: (within: ReturnType<typeof approvals.approvalRevisableReviewService.within>) => Promise<T>
    ) => inTx((tx) => work(approvals.approvalRevisableReviewService.within(tx)));
    const deletePolicy = () =>
      inTx((tx) => approvals.approvalLifecycleService.within(tx).deletePolicy(policy.id, { revokedByUserId: null }));

    return {
      tenant,
      requester,
      approver,
      groupMember,
      stranger,
      group,
      folder,
      opened,
      slug,
      dal,
      reviews,
      deletePolicy
    };
  };

  test("should show an open request to its requester and approvers, directly or through a group, but not others", async () => {
    // Setup
    const ctx = await setup();
    const countFor = (userId?: string) => ctx.dal.countByProjectId(ctx.tenant.project.id, userId);

    // Action
    const counts = await Promise.all(
      [undefined, ctx.requester.id, ctx.approver.id, ctx.groupMember.id, ctx.stranger.id].map(countFor)
    );
    const listedForGroupMember = await ctx.dal.findByProjectId({
      projectId: ctx.tenant.project.id,
      userId: ctx.groupMember.id,
      status: RequestState.Open
    });

    // Assert
    expect(counts).toEqual([
      { open: 1, closed: 0 },
      { open: 1, closed: 0 },
      { open: 1, closed: 0 },
      { open: 1, closed: 0 },
      { open: 0, closed: 0 }
    ]);
    expect(listedForGroupMember.totalCount).toBe(1);
    expect(listedForGroupMember.rows.map((row) => row.id)).toEqual([ctx.opened.id]);
  });

  test("should count a rejected request as open and a closed one as closed", async () => {
    // Setup
    const ctx = await setup();
    await ctx.reviews((reviews) =>
      reviews.review(ctx.opened.id, {
        userId: ctx.approver.id,
        decision: ApprovalRequestApprovalDecision.Rejected,
        comment: "not yet"
      })
    );
    const openWhileRejected = await ctx.dal.countByProjectId(ctx.tenant.project.id);
    const openFolders = await ctx.dal.findFolderIdsWithOpenRequests([ctx.folder.id]);

    // Action
    await ctx.reviews((reviews) => reviews.close(ctx.opened.id));

    // Assert
    expect(openWhileRejected).toEqual({ open: 1, closed: 0 });
    expect(openFolders).toEqual([ctx.folder.id]);
    expect(await ctx.dal.countByProjectId(ctx.tenant.project.id)).toEqual({ open: 0, closed: 1 });
    expect(await ctx.dal.findFolderIdsWithOpenRequests([ctx.folder.id])).toEqual([]);
    const closed = await ctx.dal.findByProjectId({ projectId: ctx.tenant.project.id, status: RequestState.Closed });
    expect(closed.rows.map((row) => row.id)).toEqual([ctx.opened.id]);
  });

  test("should keep listing a deleted policy's requests as closed, without the policy", async () => {
    // Setup
    const ctx = await setup();

    // Action
    await ctx.deletePolicy();

    // Assert
    const { rows } = await ctx.dal.findByProjectId({ projectId: ctx.tenant.project.id });
    expect(rows.map((row) => [row.id, row.status, row.policyId ?? null])).toEqual([
      [ctx.opened.id, RequestState.Closed, null]
    ]);
    expect(await ctx.dal.countByProjectId(ctx.tenant.project.id, ctx.approver.id)).toEqual({ open: 0, closed: 1 });
  });

  test("should find an open request naming a user or a group as approver, until it is closed", async () => {
    // Setup
    const ctx = await setup();
    const projectId = ctx.tenant.project.id;
    const byUser = await ctx.dal.findOpenWhereSubjectIsApprover({ projectId, userIds: [ctx.approver.id] });
    const byGroup = await ctx.dal.findOpenWhereSubjectIsApprover({ projectId, groupId: ctx.group.id });
    const byStranger = await ctx.dal.findOpenWhereSubjectIsApprover({ projectId, userIds: [ctx.stranger.id] });

    // Action
    await ctx.reviews((reviews) => reviews.merge(ctx.opened.id));

    // Assert
    expect([byUser, byGroup, byStranger]).toEqual([[{ slug: ctx.slug }], [{ slug: ctx.slug }], []]);
    expect(await ctx.dal.findOpenWhereSubjectIsApprover({ projectId, userIds: [ctx.approver.id] })).toEqual([]);
  });
});
