import { AccessScope } from "@app/db/schemas";
import { ActorContextMemo } from "@app/domains/lib/actor-context";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import {
  TActorGrantsService,
  TGroupService,
  TMembershipService,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { ActorOrgCache } from "../data-access/actor-org-cache";
import { ActorContextService } from "../services/actor-context/service";
import { TOrganizationsStores } from "../services/dependencies";
import { OrgGroupMembershipService } from "../services/org-group-memberships/service";
import { OrgIdentityMembershipService } from "../services/org-identity-memberships/service";
import { OrgPermissionService } from "../services/org-permission/service";
import { OrgUserMembershipService } from "../services/org-user-memberships/service";
import { OrganizationsService } from "../services/organizations/service";
import { SsoSessionService } from "../services/sso-session/service";
import { InMemoryOrganizationLocks } from "./in-memory-organization-locks";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";
import { InMemorySubOrgStore } from "./in-memory-sub-org-store";

// Real services over the given Access Control, orgs in memory (`organizationStore.add`). The org membership services
// and `organizationsService` need membershipService, `orgGroupMembershipService` groupService too. No billable actor counts: seat
// holders are the org's user members plus what a test adds to `machineIdentitySeats`.
export const buildOrganizations = ({
  actorGrantsService,
  roleService,
  membershipService,
  groupService,
  licenseService = new FakeLicenseService(),
  eventEmitterService = new FakeEventEmitterService()
}: {
  actorGrantsService: TActorGrantsService;
  roleService: TRoleService;
  membershipService?: TMembershipService;
  groupService?: TGroupService;
  licenseService?: TLicenseService;
  eventEmitterService?: TEventEmitterService;
}) => {
  const organizationStore = new InMemoryOrganizationStore();
  const orgPermissionService = new OrgPermissionService(actorGrantsService, roleService, new ActorContextMemo());
  const ssoSessionService = new SsoSessionService(orgPermissionService);
  const actorContextService = new ActorContextService(organizationStore, ssoSessionService, new ActorOrgCache(0));
  const organizationLocks = new InMemoryOrganizationLocks();
  const notModeled = async () => {
    throw new Error("Billable actor counts are not modeled in memory");
  };
  // orgId -> machine identities holding a seat.
  const machineIdentitySeats = new Map<string, number>();
  const billableActorStore = {
    countBillableOrgActors: notModeled,
    getBillableIdentityOwnershipBreakdown: notModeled,
    countSeatHolders: async (orgId: string) => {
      if (!membershipService) return notModeled();
      const members = await membershipService.listMembers(
        { scope: AccessScope.Organization, orgId },
        { actorType: ActorType.USER }
      );
      return members.length + (machineIdentitySeats.get(orgId) ?? 0);
    }
  };
  const transactionRunner = new InMemoryTransactionRunner<TOrganizationsStores>(organizationStore, (locks) => ({
    organizationStore,
    billableActorStore,
    organizationLocks,
    locks
  }));
  const orgUserMembershipService = membershipService
    ? new OrgUserMembershipService(
        orgPermissionService,
        licenseService,
        membershipService,
        roleService,
        organizationStore,
        transactionRunner
      )
    : undefined;
  const orgIdentityMembershipService = membershipService
    ? new OrgIdentityMembershipService(orgPermissionService, actorContextService, licenseService, membershipService)
    : undefined;
  const orgGroupMembershipService =
    membershipService && groupService
      ? new OrgGroupMembershipService(
          orgPermissionService,
          actorContextService,
          licenseService,
          membershipService,
          groupService
        )
      : undefined;
  const organizationsService = membershipService
    ? new OrganizationsService(
        organizationStore,
        billableActorStore,
        new InMemorySubOrgStore(organizationStore),
        transactionRunner,
        membershipService,
        eventEmitterService,
        orgPermissionService,
        "90d"
      )
    : undefined;
  return {
    organizationStore,
    organizationLocks,
    machineIdentitySeats,
    orgPermissionService,
    ssoSessionService,
    actorContextService,
    orgUserMembershipService,
    orgIdentityMembershipService,
    orgGroupMembershipService,
    organizationsService
  };
};
