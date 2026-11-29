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

import { ActorOrgCache } from "../data-access/actor-org-cache";
import { ActorContextService } from "../services/actor-context/service";
import { TOrganizationsStores } from "../services/dependencies";
import { IncidentContactsService } from "../services/incident-contacts/service";
import { OrgDetailsService } from "../services/org-details/service";
import { OrgMembershipService } from "../services/org-membership/service";
import { OrgPermissionService } from "../services/org-permission/service";
import { OrganizationsService } from "../services/organizations/service";
import { SsoSessionService } from "../services/sso-session/service";
import { InMemoryIncidentContactStore } from "./in-memory-incident-contact-store";
import { InMemoryOrganizationLocks } from "./in-memory-organization-locks";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";

// Real permission, actor context and org membership services over the given Access Control (usually
// buildAccessControl()), with orgs kept in memory (add them via `organizationStore.add`). Membership management needs
// the Access Control write and group services; without them `orgMembershipService` and `organizationsService` are left
// out. Billable actor counts aren't modeled in memory.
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
  const orgMembershipService =
    membershipService && groupService
      ? new OrgMembershipService(
          orgPermissionService,
          actorContextService,
          licenseService,
          membershipService,
          groupService,
          roleService
        )
      : undefined;
  const organizationLocks = new InMemoryOrganizationLocks();
  const notModeled = async () => {
    throw new Error("Billable actor counts are not modeled in memory");
  };
  const organizationsService = membershipService
    ? new OrganizationsService(
        organizationStore,
        { countBillableOrgActors: notModeled, getBillableIdentityOwnershipBreakdown: notModeled },
        new InMemoryTransactionRunner<TOrganizationsStores>(organizationStore, (locks) => ({
          organizationStore,
          billableActorStore: { countBillableOrgActors: notModeled, getBillableIdentityOwnershipBreakdown: notModeled },
          organizationLocks,
          locks
        })),
        membershipService,
        eventEmitterService
      )
    : undefined;
  const incidentContactStore = new InMemoryIncidentContactStore();
  const incidentContactsService = new IncidentContactsService(orgPermissionService, incidentContactStore);
  const orgDetailsService = new OrgDetailsService(orgPermissionService, organizationStore, "90d");
  return {
    organizationStore,
    organizationLocks,
    incidentContactStore,
    orgPermissionService,
    ssoSessionService,
    actorContextService,
    orgMembershipService,
    organizationsService,
    incidentContactsService,
    orgDetailsService
  };
};
