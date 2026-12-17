import { PermissionDeniedError } from "@app/domains/lib/errors";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";

import { ApprovalsModule } from "../module";
import { TApprovalType } from "../services/dependencies";
import { ApprovalsSeeder } from "./approvals-fixture";
import { FakeApprovalNotifier } from "./fake-approval-notifier";
import { FakeApprovalType } from "./fake-approval-type";
import { FakeApproverDirectory } from "./fake-approver-directory";
import { FakeAutoApprovalEngine } from "./fake-auto-approval-engine";
import { InMemoryApprovalsStores } from "./in-memory-approvals-stores";

// The real module over in-memory stores, with fake legacy ports and a fake directory of groups and users. The org
// permission check admits an actor into its own org only. No project permission is wired: FakeApprovalType gates
// everything itself, so a test that reaches the project check fails loudly.
export const buildApprovals = ({ now, types }: { now?: () => Date; types?: TApprovalType[] } = {}) => {
  const memory = new InMemoryApprovalsStores(now);
  const directory = new FakeApproverDirectory();
  const events = new FakeEventEmitterService();
  const notifier = new FakeApprovalNotifier();
  const engine = new FakeAutoApprovalEngine();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async ({ actor, orgId }) => {
    if (orgId && orgId !== actor.org.id) {
      throw new PermissionDeniedError({ message: "You are not a member of this organization" });
    }
    return {} as never;
  };

  const module = new ApprovalsModule({
    transactionRunner: memory.transactionRunner,
    stores: memory.stores,
    eventEmitterService: events,
    orgPermissionService,
    projectPermissionService: {
      getProjectPermission: async () => {
        throw new Error("buildApprovals has no project permission service; gate the type instead");
      }
    },
    groupService: directory.groupService,
    groupMemberService: directory.groupMemberService,
    membershipService: directory.membershipService,
    userService: directory.userService,
    now
  });
  module.registerLegacyPorts({ autoApprovalEngine: engine, notifier });
  const registered = types ?? [new FakeApprovalType()];
  registered.forEach((type) => module.registerType(type));
  module.start();

  return {
    module,
    policies: module.approvalPolicyService,
    requests: module.approvalRequestService,
    decisions: module.approvalDecisionService,
    grants: module.approvalGrantService,
    lifecycle: module.approvalLifecycleService,
    access: module.approvalAccessService,
    memory,
    stores: memory.stores,
    seed: new ApprovalsSeeder(memory),
    directory,
    events,
    notifier,
    engine
  };
};
