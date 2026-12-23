import { randomUUID } from "node:crypto";

import { ApprovalPolicyScope, ApprovalPolicyType } from "../../models/enums";
import { approvalUser } from "../../testing/approval-actor-fixture";
import { groupApprover, step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";

const NOW = new Date("2026-12-17T10:00:00Z");

describe("ApprovalAccessService.checkPolicyMatch", () => {
  test.each([
    ["has not started", "2026-12-17T11:00:00Z", false],
    ["has started", "2026-12-17T09:00:00Z", true]
  ])("should count a grant whose window %s accordingly", async (_label, startsAt, expected) => {
    // Setup
    const type = new FakeApprovalType();
    type.grant.hasStarted = (attributes, now) => new Date((attributes as { startsAt: string }).startsAt) <= now;
    const h = buildApprovals({ types: [type], now: () => NOW });
    const actor = approvalUser({ orgId: randomUUID() });
    const policy = await h.seed.policy({ organizationId: actor.orgId });
    const request = await h.seed.request(policy, { requesterId: actor.id });
    await h.seed.grant(request, { resourceId: "db-1", startsAt });

    // Action
    const match = await h.access.checkPolicyMatch(
      ApprovalPolicyType.PamAccess,
      { projectId: policy.projectId, inputs: { resourceId: "db-1" } },
      actor
    );

    // Assert
    expect(match).toMatchObject({ requiresApproval: !expected, hasActiveGrant: expected });
  });
});

describe("ApprovalAccessService.listPendingForApprover", () => {
  const setup = async () => {
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const approver = approvalUser({ orgId: randomUUID() });
    const groupId = h.directory.addGroup(approver.orgId, [approver.id]);
    const projectId = randomUUID();
    const seedPolicy = (approvers: ReturnType<typeof userApprover>[]) =>
      h.seed.policy({
        projectId,
        organizationId: approver.orgId,
        scopeType: ApprovalPolicyScope.PamFolder,
        scopeId: randomUUID(),
        steps: [step(approvers)]
      });
    const byUser = await seedPolicy([userApprover(approver.id)]);
    const byGroup = await seedPolicy([groupApprover(groupId)]);
    const pendingIds = async () =>
      (
        await h.access.listPendingForApprover(
          ApprovalPolicyType.PamAccess,
          ApprovalPolicyScope.PamFolder,
          { projectId },
          approver
        )
      ).requests.map(({ id }) => id);
    return { h, type, byUser, byGroup, pendingIds };
  };

  test("should leave out requests naming the approver only through an entry that lost its access", async () => {
    // Setup
    const { h, type, byUser, byGroup, pendingIds } = await setup();
    const own = await h.seed.request(byUser);
    await h.seed.request(byGroup);
    type.approvers.filterActiveApprovers = async ({ approvers }) =>
      approvers.filter(({ type: kind }) => kind === "user");

    // Action
    const ids = await pendingIds();

    // Assert
    expect(ids).toEqual([own.id]);
  });

  test("should ask the type once for requests that name the approver the same way", async () => {
    // Setup
    const { h, type, byUser, pendingIds } = await setup();
    const requests = [await h.seed.request(byUser), await h.seed.request(byUser)];
    const filterActiveApprovers = vi.spyOn(type.approvers, "filterActiveApprovers");

    // Action
    const ids = await pendingIds();

    // Assert
    expect(ids.sort()).toEqual(requests.map(({ id }) => id).sort());
    expect(filterActiveApprovers).toHaveBeenCalledOnce();
  });
});
