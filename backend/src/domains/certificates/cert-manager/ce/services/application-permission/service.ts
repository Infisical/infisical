import { ProjectType, ResourceType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import { ProjectResourcePermission, TProjectResourcePermissionService } from "@app/domains/platform/projects/ce/module";

import { ApplicationRoles } from "../../models/application-resource-roles";
import { ApplicationPermissionSet } from "../../models/permissions/application-roles";

export type TGetApplicationPermissionInput = {
  actor: TActorContext;
  projectId: string;
  applicationId: string;
};

export type TApplicationPermissionService = {
  // Project admins get the project-admin rules on top of their application roles. options.readFrom applies to the
  // application roles only.
  getApplicationPermission(
    input: TGetApplicationPermissionInput,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<ApplicationPermissionSet>>;
};

export class ApplicationPermissionService implements TApplicationPermissionService {
  private readonly roles = new ApplicationRoles();

  constructor(private readonly projectResourcePermissionService: TProjectResourcePermissionService) {}

  getApplicationPermission(
    { actor, projectId, applicationId }: TGetApplicationPermissionInput,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<ApplicationPermissionSet>> {
    return this.projectResourcePermissionService.getResourcePermission<ApplicationPermissionSet>(
      {
        actor,
        projectId,
        type: ProjectType.CertificateManager,
        resources: [{ resourceType: ResourceType.CertificateApplication, resourceId: applicationId }],
        roles: this.roles
      },
      options
    );
  }
}
