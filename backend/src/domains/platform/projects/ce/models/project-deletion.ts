import { ProjectType } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { alphaNumericNanoId } from "@app/lib/nanoid";

// Same grace period as a deleted environment.
export const PROJECT_SOFT_DELETE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

export type TProjectDeletionTarget = {
  id: string;
  slug: string;
  type: string;
  hasDeleteProtection?: boolean | null;
};

export type TSoftDeleteChanges = {
  deleteAfter: Date;
  softDeletedAt: Date;
  deletedByActorType: string | null;
  deletedByActorId: string | null;
  slug: string;
};

export type TDeletedProjectRecord = {
  id: string;
  orgId: string;
  slug: string;
  deleteAfter: Date;
};

// A slug no project will ask for, so a deleted project stops holding its own.
export const releasedProjectSlug = () => `del-${alphaNumericNanoId(20)}`;

export class ProjectDeletion {
  // Rules that hold before anything about the delete happens.
  static assertDeletable(project: TProjectDeletionTarget): void {
    if (project.hasDeleteProtection) {
      throw new PermissionDeniedError({ message: "Project delete protection is enabled" });
    }
    // One per org, and deleting it would cascade the data migrated into it.
    if (project.type === ProjectType.PAM) {
      throw new RuleViolationError({ message: "Privileged Access Manager projects cannot be deleted." });
    }
  }

  // Only Secrets Management projects get a grace period to be restored in; the rest, and hard deletes, go on the
  // cleanup worker's next run. A restorable project keeps its slug so it comes back unchanged, like an environment;
  // otherwise the slug is freed so a project with the same name can be created at once.
  static plan(
    project: TProjectDeletionTarget,
    {
      hardDelete,
      deletedBy,
      now = new Date()
    }: { hardDelete: boolean; deletedBy: { type: string; id: string }; now?: Date }
  ): { changes: TSoftDeleteChanges; hasGracePeriod: boolean } {
    const hasGracePeriod = !hardDelete && project.type === ProjectType.SecretManager;
    return {
      hasGracePeriod,
      changes: {
        deleteAfter: hasGracePeriod ? new Date(now.getTime() + PROJECT_SOFT_DELETE_GRACE_MS) : now,
        softDeletedAt: now,
        deletedByActorType: deletedBy.type,
        deletedByActorId: deletedBy.id,
        slug: hasGracePeriod ? project.slug : releasedProjectSlug()
      }
    };
  }

  // A deleted project keeps its slug until the cleanup worker removes it, so a new project can't take it yet.
  static assertSlugFree(slug: string, holder: { deleteAfter: Date | null } | null, now: Date = new Date()): void {
    if (!holder?.deleteAfter) return;
    throw new RuleViolationError({
      message:
        new Date(holder.deleteAfter).getTime() > now.getTime()
          ? `Project slug '${slug}' is held by a pending-deletion project. Permanently delete that project first, then retry.`
          : `Project slug '${slug}' is held by a project that is being permanently deleted. Try again in a few minutes.`
    });
  }

  static notFound(projectId: string): EntityNotFoundError {
    return new EntityNotFoundError({ message: `Deleted project with ID '${projectId}' not found` });
  }

  static graceElapsed(): RuleViolationError {
    return new RuleViolationError({
      message: "Cannot restore project: its deletion grace period has already elapsed."
    });
  }

  // A deleted project of the org; anything else answers as not found.
  static assertDeletedInOrg(
    project: { id: string; orgId: string; deleteAfter?: Date | null } | null,
    { projectId, orgId }: { projectId: string; orgId: string }
  ): TDeletedProjectRecord & { deleteAfter: Date } {
    if (!project || project.orgId !== orgId || !project.deleteAfter) throw ProjectDeletion.notFound(projectId);
    return project as TDeletedProjectRecord;
  }

  static assertRestorable(project: { deleteAfter: Date }, now: Date = new Date()): void {
    if (new Date(project.deleteAfter).getTime() <= now.getTime()) throw ProjectDeletion.graceElapsed();
  }
}
