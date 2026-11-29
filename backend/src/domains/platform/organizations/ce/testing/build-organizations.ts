import { ActorContextMemo } from "@app/domains/lib/actor-context";
import {
  TActorGrantsService,
  TGroupService,
  TMembershipService,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { ActorOrgCache } from "../data-access/actor-org-cache";
import { ActorContextService } from "../services/actor-context/service";
import { OrgMembershipService } from "../services/org-membership/service";
import { OrgPermissionService } from "../services/org-permission/service";
import { SsoSessionService } from "../services/sso-session/service";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";

// Real permission, actor context and org membership services over the given Access Control (usually
// buildAccessControl()), with orgs kept in memory (add them via `organizationStore.add`). Membership management needs
// the Access Control write and group services; without them `orgMembershipService` is left out.
export const buildOrganizations = ({
  actorGrantsService,
  roleService,
  membershipService,
  groupService,
  licenseService = new FakeLicenseService()
}: {
  actorGrantsService: TActorGrantsService;
  roleService: TRoleService;
  membershipService?: TMembershipService;
  groupService?: TGroupService;
  licenseService?: TLicenseService;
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
  return { organizationStore, orgPermissionService, ssoSessionService, actorContextService, orgMembershipService };
};
