import type { TInvitationService } from "@app/domains/platform/org-management/ce/module";
import type {
  TIdentityProjectMembershipService,
  TProjectRoleService
} from "@app/domains/platform/project-management/ce/module";

import { registerCertManagerAccessGroupsRouter } from "./groups-router";
import { registerCertManagerAccessIdentitiesRouter } from "./identities-router";
import { registerCertManagerAccessRolesRouter } from "./roles-router";
import { registerCertManagerAccessUsersRouter } from "./users-router";

export const registerCertManagerAccessRouter = async (
  server: FastifyZodProvider,
  {
    projectRoleService,
    invitationService,
    identityProjectMembershipService
  }: {
    projectRoleService: TProjectRoleService;
    invitationService: Pick<TInvitationService, "inviteToOrg">;
    identityProjectMembershipService: TIdentityProjectMembershipService;
  }
) => {
  await registerCertManagerAccessUsersRouter(server, invitationService);
  await registerCertManagerAccessIdentitiesRouter(server, identityProjectMembershipService);
  await registerCertManagerAccessGroupsRouter(server);
  await registerCertManagerAccessRolesRouter(server, projectRoleService);
};
