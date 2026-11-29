import { TPrivilegeProject, TProjectPrivilegeLookupStore } from "../services/dependencies";

type TUserRow = { username: string; email: string | null; superAdmin: boolean };

export class InMemoryProjectPrivilegeLookupStore implements TProjectPrivilegeLookupStore {
  private readonly projects = new Map<string, TPrivilegeProject & { slug: string }>();

  private readonly users = new Map<string, TUserRow>();

  private readonly identities = new Map<string, { name: string }>();

  addProject(project: TPrivilegeProject & { slug: string }): void {
    this.projects.set(project.id, project);
  }

  addUser(id: string, user: TUserRow): void {
    this.users.set(id, user);
  }

  addIdentity(id: string, identity: { name: string }): void {
    this.identities.set(id, identity);
  }

  private static view({ slug: _slug, ...project }: TPrivilegeProject & { slug: string }): TPrivilegeProject {
    return project;
  }

  async findProject(projectId: string) {
    const project = this.projects.get(projectId);
    return project ? InMemoryProjectPrivilegeLookupStore.view(project) : null;
  }

  async findProjectBySlug({ orgId, slug }: { orgId: string; slug: string }) {
    const project = [...this.projects.values()].find((row) => row.orgId === orgId && row.slug === slug);
    return project ? InMemoryProjectPrivilegeLookupStore.view(project) : null;
  }

  async findUser(userId: string) {
    return this.users.get(userId) ?? null;
  }

  async findIdentity(identityId: string) {
    return this.identities.get(identityId) ?? null;
  }
}
