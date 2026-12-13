import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ProjectPermission, TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

export type TIacPermissionService = {
  // Refuses a project of another type.
  getIacPermission(input: { actor: TActorContext; projectId: string }): Promise<ProjectPermission>;
};

export class IacPermissionService implements TIacPermissionService {
  constructor(private readonly projectPermissionService: TProjectPermissionService) {}

  getIacPermission({ actor, projectId }: { actor: TActorContext; projectId: string }): Promise<ProjectPermission> {
    return this.projectPermissionService.getProjectPermission({ actor, projectId, type: ProjectType.IacManagement });
  }
}

// Runs, locks and state versions name the person behind them; anything else acting is recorded without one.
export const userIdOf = (actor: TActorContext): string | null =>
  actor.principal.type === ActorType.USER ? actor.principal.id : null;
