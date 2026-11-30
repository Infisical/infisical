import { TProjectPrivilegeLookupStore } from "../services/dependencies";

export type TProjectPrivilegeLookupFixture = {
  store: TProjectPrivilegeLookupStore;
  newOrg: () => Promise<string>;
  addProject: (input: {
    orgId: string;
    name: string;
    slug: string;
    allowsAdditionalPrivileges: boolean;
  }) => Promise<string>;
  scheduleDeletion: (projectId: string) => Promise<void>;
  addUser: (input: {
    username: string;
    email: string;
    superAdmin: boolean;
    firstName: string;
    lastName: string;
  }) => Promise<string>;
  addIdentity: (input: { orgId: string; name: string }) => Promise<string>;
};

// What every TProjectPrivilegeLookupStore must do, run in memory and on Postgres.
export const projectPrivilegeLookupStoreContract = (
  name: string,
  makeFixture: () => Promise<TProjectPrivilegeLookupFixture>
) => {
  describe(`${name} (project privilege lookup store contract)`, () => {
    test("should find a project by id, and by slug only in its own org", async () => {
      // Setup
      const { store, newOrg, addProject } = await makeFixture();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const slug = `p-${Math.random().toString(36).slice(2, 10)}`;
      const projectId = await addProject({ orgId, name: "Payments", slug, allowsAdditionalPrivileges: true });

      // Action
      const byId = await store.findProject(projectId);
      const bySlug = await store.findProjectBySlug({ orgId, slug });
      const elsewhere = await store.findProjectBySlug({ orgId: otherOrgId, slug });

      // Assert
      expect(byId).toEqual({ id: projectId, orgId, name: "Payments", allowsAdditionalPrivileges: true });
      expect(bySlug?.id).toBe(projectId);
      expect(elsewhere).toBeNull();
    });

    test("should not find a project scheduled for deletion, by id or by slug", async () => {
      // Setup
      const { store, newOrg, addProject, scheduleDeletion } = await makeFixture();
      const orgId = await newOrg();
      const slug = `p-${Math.random().toString(36).slice(2, 10)}`;
      const projectId = await addProject({ orgId, name: "Leaving", slug, allowsAdditionalPrivileges: true });
      await scheduleDeletion(projectId);

      // Action
      const byId = await store.findProject(projectId);
      const bySlug = await store.findProjectBySlug({ orgId, slug });

      // Assert
      expect(byId).toBeNull();
      expect(bySlug).toBeNull();
    });

    test("should report a project that turned additional privileges off", async () => {
      // Setup
      const { store, newOrg, addProject } = await makeFixture();
      const orgId = await newOrg();
      const projectId = await addProject({
        orgId,
        name: "Locked",
        slug: `p-${Math.random().toString(36).slice(2, 10)}`,
        allowsAdditionalPrivileges: false
      });

      // Action
      const project = await store.findProject(projectId);

      // Assert
      expect(project?.allowsAdditionalPrivileges).toBe(false);
    });

    test("should find a user's profile and an identity's name, and nothing for an unknown id", async () => {
      // Setup
      const { store, newOrg, addUser, addIdentity } = await makeFixture();
      const orgId = await newOrg();
      const username = `ada-${Math.random().toString(36).slice(2, 10)}@example.com`;
      const userId = await addUser({
        username,
        email: username,
        superAdmin: true,
        firstName: "Ada",
        lastName: "Lovelace"
      });
      const identityId = await addIdentity({ orgId, name: "deployer" });

      // Action
      const user = await store.findUser(userId);
      const identity = await store.findIdentity(identityId);
      const unknown = await store.findUser("00000000-0000-0000-0000-000000000000");

      // Assert
      expect(user).toEqual({ username, email: username, superAdmin: true, firstName: "Ada", lastName: "Lovelace" });
      expect(identity).toEqual({ name: "deployer" });
      expect(unknown).toBeNull();
    });
  });
};
