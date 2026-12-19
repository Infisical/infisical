import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

type TPamProjectRole = "admin" | "member";

// The PAM project role each actor holds; an actor without one is refused as a non-member, as Projects refuses it.
// `failure` replaces every lookup's answer with that error.
export class FakePamProjectRoles {
  private readonly roles = new Map<string, TPamProjectRole>();

  failure: Error | null = null;

  readonly lookups: { actorId: string; projectId: string }[] = [];

  assign(actorId: string, projectId: string, role: TPamProjectRole): this {
    this.roles.set(`${actorId}:${projectId}`, role);
    return this;
  }

  asProjectPermissionService(): TProjectPermissionService {
    return {
      getProjectPermission: async ({
        actor,
        projectId
      }: {
        actor: { principal: { id: string } };
        projectId: string;
      }) => {
        this.lookups.push({ actorId: actor.principal.id, projectId });
        if (this.failure) throw this.failure;
        const role = this.roles.get(`${actor.principal.id}:${projectId}`);
        if (!role)
          throw new PermissionDeniedError({ message: `You are not a member of this project with ID ${projectId}.` });
        return { hasRole: ({ slug }: { slug: string }) => slug === role };
      }
    } as unknown as TProjectPermissionService;
  }
}
