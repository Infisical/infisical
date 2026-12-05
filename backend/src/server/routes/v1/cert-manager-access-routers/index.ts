import type { TInvitationService } from "@app/domains/platform/org-management/ce/module";
import type { TProjectRoleService } from "@app/domains/platform/project-management/ce/module";

import { registerCertManagerAccessGroupsRouter } from "./groups-router";
import { registerCertManagerAccessIdentitiesRouter } from "./identities-router";
import { registerCertManagerAccessRolesRouter } from "./roles-router";
import { registerCertManagerAccessUsersRouter } from "./users-router";

export const registerCertManagerAccessRouter = async (
  server: FastifyZodProvider,
  {
    projectRoleService,
    invitationService
  }: { projectRoleService: TProjectRoleService; invitationService: Pick<TInvitationService, "inviteToOrg"> }
) => {
  await registerCertManagerAccessUsersRouter(server, invitationService);
  await registerCertManagerAccessIdentitiesRouter(server);
  await registerCertManagerAccessGroupsRouter(server);
  await registerCertManagerAccessRolesRouter(server, projectRoleService);
};
