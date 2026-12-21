import { Knex } from "knex";

import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { poolStoreConnection, ReadFrom, singleStoreConnection } from "@app/domains/lib/data-access";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction, TransactionRunner } from "@app/domains/lib/transactions";
import { AccessControlModule } from "@app/domains/platform/access-control/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";

import { ApprovalGrantStore } from "../../data-access/approval-grant-store";
import { ApprovalPolicyStore } from "../../data-access/approval-policy-store";
import { ApprovalRequestStore } from "../../data-access/approval-request-store";
import { ApprovalGrant } from "../../models/approval-grant";
import { ApprovalPolicy } from "../../models/approval-policy";
import { ApprovalRequest } from "../../models/approval-request";
import { ApprovalRequestGrantStatus, ApproverType, EnforcementLevel } from "../../models/enums";
import { Requester } from "../../models/requester";

const primary = { readFrom: ReadFrom.Primary };

// Polls until a session waits on a row lock, so the test knows it's contended instead of guessing with a sleep.
const waitForRowLockWaiter = async (db: Knex) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`
    );
    if (waiting.rows.length) return;
  }
  throw new Error("Nothing waited on a row lock");
};

// The secret access grant hook and a member removal, on Postgres: the approval locks the request row, then the
// requester's membership rows, then writes the privilege, all in one transaction; the removal locks the same membership
// rows, deletes the privileges and closes their grants through the handler Approvals registers, in its own.
describe("Granting access in the approval's transaction, against a member removal", () => {
  const h = setupIntegration();

  const setup = async () => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id });
    const [requester, approver] = await Promise.all([h.factories.user(), h.factories.user()]);
    await h.factories.projectMembership({ orgId: org.id, projectId: project.id, userId: requester.id });

    const accessControl = new AccessControlModule({
      db: h.db,
      keyStore: new InMemoryKeyStore(),
      eventEmitterService: new FakeEventEmitterService(),
      cacheMarkerTtlSeconds: 0
    });
    // What domains.ts registers, minus the lifecycle service around it.
    const grantsRunner = new TransactionRunner<{ approvalGrantStore: ApprovalGrantStore }>(h.db, (trx) => ({
      approvalGrantStore: new ApprovalGrantStore(singleStoreConnection(trx))
    }));
    accessControl.onPrivilegeGrantsDeleted(async (tx, grantIds) => {
      await grantsRunner
        .within(tx)
        .run(({ stores }) => stores.approvalGrantStore.revokeActiveByIds(grantIds, new Date()));
    });

    const connection = poolStoreConnection(h.db);
    const policy = await new ApprovalPolicyStore(connection).create(
      ApprovalPolicy.create({
        projectId: project.id,
        organizationId: org.id,
        type: "secret-access",
        name: "Prod",
        conditions: [],
        constraints: {},
        steps: [
          {
            name: null,
            requiredApprovals: 1,
            notifyApprovers: false,
            approvers: [{ type: ApproverType.User, id: approver.id }]
          }
        ],
        enforcementLevel: EnforcementLevel.Hard,
        bypassers: [],
        scopeType: null,
        scopeId: null
      })
    );
    const request = await new ApprovalRequestStore(connection).create(
      ApprovalRequest.open({
        projectId: project.id,
        organizationId: org.id,
        policy: { id: policy.id, type: policy.type, scopeType: null, scopeId: null, steps: policy.snapshotSteps() },
        requester: Requester.user(requester.id, { name: "Rae", email: "rae@example.com" }),
        payload: { permissions: [] },
        expiresAt: new Date(Date.now() + 60_000)
      })
    );

    const projectScope = { scope: AccessScope.Project, orgId: org.id, projectId: project.id } as const;
    const grants = new ApprovalGrantStore(connection);
    return { org, project, requester, request, accessControl, projectScope, grants };
  };

  type TSetup = Awaited<ReturnType<typeof setup>>;

  // The hook's work, as approveRequest runs it: lock the request, issue the grant, lock the memberships, write the
  // privilege. Returns false when the requester no longer reaches the project.
  const grantWithin = async (trx: Knex, ctx: TSetup) => {
    const tx = sealKnexTransaction(trx);
    await new ApprovalRequestStore(singleStoreConnection(trx)).findByIdForUpdate(ctx.request.id);
    const grant = await new ApprovalGrantStore(singleStoreConnection(trx)).create(
      ApprovalGrant.issue({ attributes: {}, expiresAt: null }, ctx.request)
    );
    const isMember = await ctx.accessControl.membershipService
      .within(tx)
      .lockUserProjectMemberships({ projectId: ctx.project.id, userId: ctx.requester.id });
    if (!isMember) return { grant, privilege: null };
    const privilege = await ctx.accessControl.privilegeService.within(tx).createGrantPrivilege({
      projectId: ctx.project.id,
      userId: ctx.requester.id,
      grantId: grant.id,
      name: `requested-privilege-${grant.id.slice(0, 8)}`,
      packedRules: [],
      window: null
    });
    return { grant, privilege };
  };

  test("should make a removal wait for the approval, then delete its privilege and revoke its grant", async () => {
    // Setup
    const ctx = await setup();
    const approval = await h.db.transaction();
    const { grant, privilege } = await grantWithin(approval, ctx);
    let removedWhileHeld = false;

    // Action
    const removal = ctx.accessControl.membershipService
      .removeMembers({ scope: ctx.projectScope, actors: [Actor.user(ctx.requester.id)] })
      .then((result) => {
        removedWhileHeld = true;
        return result;
      });
    await waitForRowLockWaiter(h.db);
    const removedBeforeCommit = removedWhileHeld;
    await approval.commit();
    const { removed } = await removal;

    // Assert
    expect(removedBeforeCommit).toBe(false);
    expect(removed).toHaveLength(1);
    expect(await ctx.accessControl.privilegeService.findPrivilegeById(privilege!.id)).toBeNull();
    expect((await ctx.grants.findById(grant.id, primary))?.status).toBe(ApprovalRequestGrantStatus.Revoked);
  });

  test("should refuse the grant when a removal committed while the approval waited on the membership rows", async () => {
    // Setup
    const ctx = await setup();
    const removal = await h.db.transaction();
    await ctx.accessControl.membershipService
      .within(sealKnexTransaction(removal))
      .removeMembers({ scope: ctx.projectScope, actors: [Actor.user(ctx.requester.id)] });

    // Action
    const granting = h.db.transaction((approval) => grantWithin(approval, ctx));
    await waitForRowLockWaiter(h.db);
    await removal.commit();
    const { privilege } = await granting;

    // Assert
    expect(privilege).toBeNull();
  });

  test("should leave neither the privilege nor the grant when the approval rolls back", async () => {
    // Setup
    const ctx = await setup();
    let written: Awaited<ReturnType<typeof grantWithin>> | undefined;

    // Action
    const approving = h.db.transaction(async (approval) => {
      written = await grantWithin(approval, ctx);
      throw new Error("approval failed after the privilege was written");
    });

    // Assert
    await expect(approving).rejects.toThrow("approval failed after the privilege was written");
    expect(await ctx.accessControl.privilegeService.findPrivilegeById(written!.privilege!.id)).toBeNull();
    expect(await ctx.grants.findById(written!.grant.id, primary)).toBeNull();
  });
});
