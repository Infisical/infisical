import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import type {
  TAuditStreamActivityPolicy,
  TSessionActivityOption,
  TStreamEventPayload
} from "@app/domains/platform/audit-log-streams/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { PamSessionActivityEvent, TPamSessionActivityEventRecord } from "../../models/pam-session-activity-event";

// PAM gives org admins no session access, so only a PAM product admin may route session content.
export class PamStreamActivityPolicyService implements TAuditStreamActivityPolicy {
  constructor(
    private readonly projectsService: TProjectsService,
    private readonly projectPermissionService: TProjectPermissionService
  ) {}

  async assertCanConfigure(actor: TActorContext): Promise<void> {
    const pamProjectId = await this.projectsService.findNewestLiveProjectId({
      orgId: actor.org.id,
      type: ProjectType.PAM
    });

    let isPamProductAdmin = false;
    if (pamProjectId) {
      try {
        const permission = await this.projectPermissionService.getProjectPermission({
          actor,
          projectId: pamProjectId,
          type: ProjectType.PAM
        });
        isPamProductAdmin = permission.hasRole({ slug: ProjectMembershipRole.Admin });
      } catch (error) {
        // Thrown for actors outside the PAM project.
        if (!(error instanceof PermissionDeniedError)) throw error;
      }
    }

    if (!isPamProductAdmin) {
      throw new PermissionDeniedError({
        message:
          "Only PAM product admins can send PAM session activity to a log stream or change a stream that sends it. Ask a PAM admin to make this change."
      });
    }
  }

  // eslint-disable-next-line class-methods-use-this
  isActivityEvent(payload: TStreamEventPayload): boolean {
    return PamSessionActivityEvent.isActivityEvent(payload);
  }

  // eslint-disable-next-line class-methods-use-this
  prepareForDelivery(payload: TStreamEventPayload, option: TSessionActivityOption | null): TStreamEventPayload | null {
    if (!option) return null;
    const prepared = PamSessionActivityEvent.restore(payload as unknown as TPamSessionActivityEventRecord).forStream(
      option.includeOutput
    );
    return prepared ? (prepared.toJSON() as unknown as TStreamEventPayload) : null;
  }
}
